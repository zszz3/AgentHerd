import { randomUUID } from "node:crypto";
import {
  RUN_MAPPING,
  type RunDesktop,
  type RunMapping,
  type RunPreview,
  type RunReview,
  type Store,
  validRepository,
} from "@agentherd/core";
import type { AgentProfile } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import { checkCodex } from "./github-run-client.ts";
import { readGitHubRun } from "./github-run-reader.ts";

export type Ticket = { id: string; generation: number; nonce: string };
export type ProjectChoice = { id: string; name: string; repository: string; channelOnly: boolean };
export type CodexSupport = Awaited<ReturnType<typeof checkCodex>>["status"];
export type ReviewDocument = Ticket &
  ({ preview: RunPreview } | { projects: ProjectChoice[]; support: CodexSupport });
export interface RunPort {
  postMessage(message: unknown): void;
  on(type: "message", listener: (e: { data: unknown }) => void): void;
  on(type: "close", listener: () => void): void;
  start(): void;
  close(): void;
}

/** Receives only the MessagePort transferred by the parent of this utility process. */
export class GitHubRunDesktop implements RunDesktop {
  onDisconnect?: () => void;
  private readonly launches = new WeakSet<AgentProfile>();
  private readonly read: typeof readGitHubRun;
  private port?: RunPort;
  private store?: Store;
  private codex: (() => AgentProfile | undefined) | undefined;
  private current?: { ticket: Ticket; review: RunReview };
  private settings?: Ticket & { support?: CodexSupport };
  private generation = 0;

  constructor(read: typeof readGitHubRun = readGitHubRun) {
    this.read = read;
  }

  async prepare(profile: AgentProfile): Promise<AgentProfile> {
    const check = await checkCodex(profile);
    if (check.status !== "matched") return profile;
    this.launches.add(check.profile);
    return check.profile;
  }

  verified(profile: AgentProfile, name: string, version: string | undefined): boolean {
    return (
      this.available() &&
      this.launches.has(profile) &&
      name === "@agentclientprotocol/codex-acp" &&
      version === "2.5.0"
    );
  }

  available(): boolean {
    return !!this.port && !!this.store;
  }

  use(store: Store | undefined, codex?: () => AgentProfile | undefined): void {
    if (this.store && this.store !== store) this.onDisconnect?.();
    this.current?.review.cancel();
    if (this.settings) this.send({ kind: "retire", id: this.settings.id });
    delete this.settings;
    this.codex = codex;
    if (store) this.store = store;
    else delete this.store;
  }

  attach(port: RunPort): void {
    if (this.port) {
      port.close();
      return;
    }
    this.port = port;
    port.on("close", () => this.disconnect(port));
    port.on("message", ({ data }) => {
      if (this.port !== port) return;
      try {
        this.receive(data);
      } catch {
        this.disconnect(port);
      }
    });
    port.start();
  }

  private disconnect(port: RunPort): void {
    if (this.port !== port) return;
    delete this.port;
    this.onDisconnect?.();
    delete this.settings;
    this.current?.review.cancel();
    port.close();
  }

  private send(data: unknown): void {
    const port = this.port;
    if (!port) return;
    try {
      port.postMessage(data);
    } catch {
      this.disconnect(port);
    }
  }

  private ticket(): Ticket {
    return { id: randomUUID(), generation: ++this.generation, nonce: randomUUID() };
  }

  offer(review: RunReview): void {
    if (!this.available() || this.current || review.signal.aborted) {
      review.cancel();
      return;
    }
    const ticket = this.ticket();
    this.current = { ticket, review };
    review.signal.addEventListener(
      "abort",
      () => {
        if (this.current?.ticket !== ticket) return;
        delete this.current;
        this.send({ kind: "retire", id: ticket.id });
      },
      { once: true },
    );
    this.send({ kind: "available", id: ticket.id });
  }

  private async openSettings(store: Store): Promise<void> {
    // Coalesce clicks during the file check. A second click then focuses the open window.
    if (this.settings && !this.settings.support) return;
    this.settings ??= this.ticket();
    const ticket = this.settings;
    const support = ticket.support ?? (await checkCodex(this.codex?.())).status;
    if (this.settings !== ticket) return;
    this.settings.support = support;
    const projects = store.projects.projects().map(({ id, name }) => {
      const saved = store.getState<RunMapping>(RUN_MAPPING + id);
      return {
        id,
        name: redact(name),
        repository: validRepository(saved?.repository) ? saved.repository : "",
        channelOnly: saved?.channelOnly === true,
      };
    });
    this.send({ kind: "document", document: { ...ticket, projects, support } });
  }

  private receive(input: unknown): void {
    if (!input || typeof input !== "object" || !this.store) return;
    const data = input as Record<string, unknown>;
    const matches = (ticket: Ticket) =>
      ticket.id === data.id && ticket.generation === data.generation && ticket.nonce === data.nonce;
    const store = this.store;
    if (data.kind === "settings") {
      const port = this.port;
      void this.openSettings(store).catch(() => {
        if (port && this.store === store) this.disconnect(port);
      });
      return;
    }
    if (this.settings && matches(this.settings)) {
      delete this.settings;
      if (
        data.kind !== "save" ||
        typeof data.channelOnly !== "boolean" ||
        !store.projects.projects().some((p) => p.id === data.project)
      )
        return;
      const key = RUN_MAPPING + data.project;
      if (data.repository === "") store.deleteState(key);
      else if (validRepository(data.repository))
        store.setState(key, {
          revision: randomUUID(),
          repository: data.repository,
          channelOnly: data.channelOnly,
        });
      return;
    }
    const active = this.current;
    if (!active) return;
    const { ticket, review } = active;
    if (data.kind === "open" && data.id === ticket.id) {
      this.send({ kind: "document", document: { ...ticket, preview: review.preview } });
      return;
    }
    if (!matches(ticket)) return;
    if (data.kind === "cancel") {
      review.cancel();
      return;
    }
    if (
      data.kind !== "submit" ||
      typeof data.value !== "string" ||
      !/^[\x21-\x7e]{1,512}$/.test(data.value)
    ) {
      review.cancel();
      return;
    }
    const settle = review.claim();
    if (!settle) return;
    try {
      void this.read(review.preview.url, data.value).then(settle, () => settle("unsure"));
    } catch {
      settle("unsure");
    }
  }
}
