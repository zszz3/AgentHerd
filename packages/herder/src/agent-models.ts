// Which models from the owner's list each agent can run, and the env that makes it run one
// (ADR 0025). The Herder picks a model per task; the agent gets it through env, never through
// its command line, so the key stays out of `ps`.

import type { ModelService, ModelSettings, SecretStore } from "@agentherd/core";
import { parseModelRef } from "@agentherd/core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getProviders } from "@earendil-works/pi-ai/compat";
import { loginOf } from "./logins.ts";
import {
  notReadyReason,
  PI_KEY_ENV,
  PI_MODEL_ENV,
  resolveModel,
  serviceKey,
  serviceReady,
} from "./models.ts";

/** Env names for agents that read the key from a variable named in their config. */
export const CODEX_KEY_ENV = "AGENTHERD_CODEX_KEY";
export const CODEX_PROVIDER = "agentherd";

/** GPT-family models (gpt-*, o1/o3/o4…, codex-*), optionally behind a vendor prefix. */
export function isGptModel(id: string): boolean {
  return /(^|\/)(gpt-|chatgpt|codex|o[1-9](-|$))/i.test(id);
}

/**
 * The agent for a model when the owner does not name one (ADR 0031, 0066): Codex for GPT models;
 * Claude Code for a hard coding task when it can run the model (`runners`, the agents that can);
 * Pi for everything else. Falls back to Pi when the chosen agent is not installed, and to the
 * first agent when Pi is not either.
 */
export function agentForModel(
  ref: string | undefined,
  agentIds: readonly string[],
  hard = false,
  runners?: readonly string[],
): string {
  const id = ref === undefined ? "" : ref.slice(ref.indexOf("/") + 1);
  if (
    isGptModel(id) &&
    agentIds.includes("codex") &&
    (runners === undefined || runners.includes("codex"))
  )
    return "codex";
  if (hard && agentIds.includes("claude") && runners?.includes("claude") === true) return "claude";
  if (agentIds.includes("pi")) return "pi";
  const first = agentIds[0];
  if (first === undefined) throw new Error("no agent installed");
  return first;
}

/**
 * Claude Code speaks only Anthropic's Messages API (ADR 0066), with a key: a subscription sign-in
 * (ADR 0068) keeps its token in the host, so those models run in Pi (ADR 0069).
 */
export function claudeCanRun(model: Model<Api>): boolean {
  return model.api === "anthropic-messages" && loginOf(model) === undefined;
}

/**
 * Whether Codex can run a model. Codex speaks only the Responses API (ADR 0031), so it takes:
 * GPT models on any OpenAI-style endpoint, any model pi-ai already reaches through Responses, and
 * any model of the owner's own OpenAI-compatible services — relays often offer Responses for
 * every model (checked on api.blueberrys.site with claude-opus-5-5 and gemini-3.8-flash). Other
 * built-in providers (DeepSeek, Moonshot…) have no Responses endpoint and stay with Pi. A relay
 * without Responses fails Codex's first turn and the task moves to Pi (ADR 0043).
 */
export function codexCanRun(model: Model<Api>): boolean {
  // Subscription tokens are fetched per request through Pi's bridge (ADR 0068); Codex would need
  // the account's refresh token, which never leaves the host.
  if (loginOf(model) !== undefined) return false;
  if (model.api === "openai-responses") return true;
  if (model.api !== "openai-completions") return false;
  if (isGptModel(model.id)) return true;
  return !(getProviders() as string[]).includes(model.provider);
}

/**
 * The env that makes an agent use a model, or `undefined` when the agent cannot use it.
 * - pi: any pi-ai model, through the bridge's model extension (verified with Pi 1.5.0). A
 *   subscription model carries its service id; the host adds the socket Pi asks for tokens on.
 * - codex: models `codexCanRun` accepts, as a custom provider in `CODEX_CONFIG` (read by
 *   codex-acp).
 * - claude: Anthropic-style models (`claudeCanRun`), through the env Claude Code reads. Every
 *   model alias (haiku, sonnet, opus and the background model) is the chosen model, so no call
 *   goes to a model the service does not have.
 */
export function agentModelEnv(
  agentId: string,
  model: Model<Api>,
  key: string | undefined,
): Record<string, string> | undefined {
  switch (agentId) {
    case "pi":
      return { [PI_MODEL_ENV]: JSON.stringify(model), [PI_KEY_ENV]: key ?? "none" };
    case "codex":
      if (!codexCanRun(model)) return undefined;
      return {
        CODEX_CONFIG: JSON.stringify({
          model: model.id,
          model_provider: CODEX_PROVIDER,
          model_providers: {
            [CODEX_PROVIDER]: {
              name: "AgentHerd",
              base_url: model.baseUrl,
              env_key: CODEX_KEY_ENV,
              wire_api: "responses",
            },
          },
        }),
        MODEL_PROVIDER: CODEX_PROVIDER,
        [CODEX_KEY_ENV]: key ?? "none",
      };
    case "claude": {
      if (!claudeCanRun(model)) return undefined;
      const headers = Object.entries(model.headers ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n");
      return {
        ANTHROPIC_BASE_URL: model.baseUrl,
        ANTHROPIC_API_KEY: key ?? "none",
        ANTHROPIC_MODEL: model.id,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model.id,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model.id,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id,
        ANTHROPIC_SMALL_FAST_MODEL: model.id,
        CLAUDE_CODE_SUBAGENT_MODEL: model.id,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...(headers === "" ? {} : { ANTHROPIC_CUSTOM_HEADERS: headers }),
      };
    }
    default:
      return undefined;
  }
}

export interface ModelChoice {
  /** "service/model" */
  ref: string;
  /** Profile ids that can run this model. */
  agents: string[];
}

function resolved(service: ModelService, id: string): Model<Api> | undefined {
  try {
    return resolveModel(service, id);
  } catch {
    return undefined;
  }
}

/** Every model in the owner's list, with the agents (of `agentIds`) that can run it. */
export function modelChoices(settings: ModelSettings, agentIds: string[]): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const service of settings.services) {
    for (const id of service.models) {
      const model = resolved(service, id);
      if (model === undefined) continue;
      // The key does not change which agents can use a model; a placeholder is enough here.
      const agents = agentIds.filter((a) => agentModelEnv(a, model, "key") !== undefined);
      out.push({ ref: `${service.id}/${id}`, agents });
    }
  }
  return out;
}

/**
 * The env for running `agentId` with the model `ref` ("service/model").
 * @throws When the model is not in the list, has no key, or the agent cannot run it.
 */
export function modelEnvFor(
  settings: ModelSettings,
  secrets: SecretStore,
  agentId: string,
  ref: string,
  env?: Record<string, string>,
): Record<string, string> {
  return modelLaunchFor(settings, secrets, agentId, ref, env).env;
}

export interface AgentLaunch {
  env: Record<string, string>;
}

/**
 * What running `agentId` with the model `ref` ("service/model") takes.
 * @throws When the model is not in the list, has no key, or the agent cannot run it.
 */
export function modelLaunchFor(
  settings: ModelSettings,
  secrets: SecretStore,
  agentId: string,
  ref: string,
  env?: Record<string, string>,
): AgentLaunch {
  const { serviceId, model: id } = parseModelRef(ref);
  const service = settings.services.find((s) => s.id === serviceId);
  if (service === undefined || !service.models.includes(id)) {
    throw new Error(`model "${ref}" is not in the model list`);
  }
  const model = resolveModel(service, id);
  if (!serviceReady(service, secrets, env)) throw new Error(notReadyReason(service));
  const key = serviceKey(service, secrets, env);
  const out = agentModelEnv(agentId, model, key);
  if (out === undefined) throw new Error(`agent "${agentId}" cannot run model "${ref}"`);
  return { env: out };
}
