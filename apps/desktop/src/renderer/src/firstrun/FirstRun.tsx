// The first run: one question per screen, over the whole window, with Back and Continue.
// Order: 欢迎 → 怎么叫你 → 选主管形象 → 绑定飞书 → 添加模型服务 → 给主管选模型 → 完成 (ADR 0091).
// Every step after 欢迎 can wait.

import type { PetFigure } from "@agentherd/host/api";
import { ArrowRight, Loader2 } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useFeishuSetup } from "../components/FeishuSetup";
import { FoundServices } from "../components/FoundServices";
import { Logo } from "../components/Logo";
import { useServiceDraft } from "../components/ServiceDraft";
import { ServiceChooser, ServiceForm } from "../components/ServiceForm";
import { Button } from "../components/ui";
import { devOpen } from "../dev-bridge";
import { isMac } from "../platform";
import { call, useApp } from "../store";
import {
  BODY,
  DoneBody,
  FeishuBody,
  FigureBody,
  HerderBody,
  NameBody,
  ServiceListBody,
  useHerderChoice,
} from "./FirstRunSteps";
import "./first-run.css";

type Step = "welcome" | "name" | "figure" | "feishu" | "service" | "herder" | "done";
/** The parts of the service step: the saved list, the grid of services, then one form. */
type ServicePart = "list" | "pick" | "form";

/**
 * The column of the service chooser and form: wider than the other steps, and as high as the
 * window leaves, so the window itself does not scroll; the lists inside scroll on their own.
 */
const WIDE = "w-full max-w-[880px]";
/** The form fills the height the window leaves; the chooser takes only what it needs. */
const FILL = "h-[max(300px,calc(100vh-296px))]";
const UP_TO = "max-h-[max(200px,calc(100vh-296px))]";

const ORDER: readonly Step[] = ["welcome", "name", "figure", "feishu", "service", "herder", "done"];
/** The steps that get a dot; 欢迎 does not. */
const DOTTED: readonly Step[] = ["name", "figure", "feishu", "service", "herder", "done"];

/** Runs a state change as a view transition where the browser has them (fade and blur). */
function transition(change: () => void) {
  if (typeof document.startViewTransition !== "function") {
    change();
    return;
  }
  document.startViewTransition(() => flushSync(change));
}

function Dots({ step }: { step: Step }) {
  const at = DOTTED.indexOf(step);
  return (
    <div className="ah-fr-dots flex h-1.5 items-center gap-1.5" aria-hidden>
      {DOTTED.map((s, i) => (
        <span
          key={s}
          className={`h-1.5 rounded-full transition-all duration-300 ${
            i === at ? "w-[22px] bg-ink" : i < at ? "w-1.5 bg-ink-muted" : "w-1.5 bg-line-strong"
          }`}
        />
      ))}
    </div>
  );
}

function Heading({ title, hint }: { title: string; hint: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 text-center">
      <h1 className="font-semibold text-2xl text-ink tracking-[-0.4px]">{title}</h1>
      <p className="max-w-[420px] text-ink-muted text-base leading-6">{hint}</p>
    </div>
  );
}

export function FirstRun() {
  const finish = useApp((s) => s.finishFirstRun);
  const services = useApp((s) => s.models?.services ?? []);
  const herderRef = useApp((s) => s.models?.roles.herder);
  const flow = useFeishuSetup();
  const draft = useServiceDraft();
  const herder = useHerderChoice();
  const figure = useApp((s) => s.status?.pet?.figure ?? "deepseek");
  // What the Herder calls the owner: saved on 继续, kept until AgentHerd runs (ADR 0091).
  const [name, setName] = useState("");
  const savedName = useRef("");
  useEffect(() => {
    void call((h) => h.ownerProfile()).then((p) => {
      const known = p?.称呼 ?? "";
      savedName.current = known;
      setName((n) => (n === "" ? known : n));
    });
  }, []);
  const saveName = async () => {
    const next = name.trim();
    if (next !== savedName.current) {
      const saved = await call((h) => h.setProfile("称呼", next));
      if (saved === undefined) return;
      savedName.current = next;
    }
    forward();
  };
  const pickFigure = async (next: PetFigure) => {
    const status = await call((h) => h.updateSettings({ pet: { figure: next } }));
    if (status !== undefined) useApp.setState({ status });
  };
  // Dev previews (`?open=first-run-pick` / `first-run-form`, fake bridge only) start at the
  // service step.
  const [preview] = useState(() => devOpen()?.match(/^first-run-(pick|form)$/)?.[1] ?? null);
  const [step, setStep] = useState<Step>(
    preview !== null ? "service" : window.location.hash === "#onboarding-done" ? "done" : "welcome",
  );
  const [part, setPart] = useState<ServicePart>(
    preview === "form" ? "form" : preview === "pick" || services.length === 0 ? "pick" : "list",
  );
  const previewed = useRef(false);
  const preset = draft.shown.find((p) => p.provider === "openrouter");
  if (preview === "form" && !previewed.current && preset !== undefined) {
    previewed.current = true;
    draft.pick({ kind: "builtin", provider: preset });
    draft.setPicked(preset.models.slice(0, 3).map((m) => m.id));
  }
  const running = useRef(flow.running);
  running.current = flow.running;

  // A binding still running when the flow closes is cancelled.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once, when the flow closes
  useEffect(
    () => () => {
      if (running.current) void flow.cancel();
    },
    [],
  );

  const go = (next: Step, nextPart?: ServicePart) =>
    transition(() => {
      if (step === "feishu" && next !== "feishu" && flow.running) void flow.cancel();
      setStep(next);
      if (next === "service") setPart(nextPart ?? (services.length > 0 ? "list" : "pick"));
    });
  const goPart = (next: ServicePart) => transition(() => setPart(next));
  const forward = () => go(ORDER[ORDER.indexOf(step) + 1] ?? "done");

  const back = () => {
    if (step === "service" && part === "form") return goPart("pick");
    if (step === "service" && part === "pick" && services.length > 0) return goPart("list");
    if (step === "herder") return go("service");
    go(ORDER[ORDER.indexOf(step) - 1] ?? "welcome");
  };

  const saveService = async () => {
    if (await draft.save()) go("herder");
  };

  let title = "";
  let hint: ReactNode = "";
  let body: ReactNode = null;
  let primary = "继续";
  let ready = true;
  let reason: string | undefined;
  let onPrimary = forward;
  let busy = false;

  switch (step) {
    case "welcome":
      break;
    case "name":
      title = "主管怎么叫你？";
      hint = "写一个你习惯的称呼，主管偶尔会这么叫你。以后在「记忆」页也能改。";
      body = <NameBody name={name} setName={setName} />;
      onPrimary = () => void saveName();
      break;
    case "figure":
      title = "选主管形象";
      hint = "主管会以这个样子待在桌面一角，有事会动、会说话。以后在「设置」里也能换。";
      body = <FigureBody figure={figure} pick={(f) => void pickFigure(f)} />;
      break;
    case "feishu":
      title = "绑定飞书（可选）";
      hint = "你可以直接用桌宠派任务。扫码绑定后，也能在飞书里派任务、看进度和处理审批。";
      body = <FeishuBody flow={flow} />;
      if (!flow.bound) primary = flow.running ? "取消绑定并继续" : "先用桌宠";
      busy = flow.busy;
      break;
    case "service":
      if (part === "list") {
        title = "添加模型服务";
        hint = "已添加的模型服务。可以直接继续，也可以再加一个。";
        body = (
          <div className={`${BODY} flex flex-col gap-5`}>
            <ServiceListBody onAdd={() => goPart("pick")} />
            <FoundServices />
          </div>
        );
      } else if (part === "pick") {
        title = "添加模型服务";
        hint = "主管要用一个大模型来读懂任务。选择你有 Key 的服务。";
        body = (
          <div className={`${WIDE} ${UP_TO} flex flex-col`}>
            <ServiceChooser draft={draft} onPicked={() => goPart("form")} />
          </div>
        );
        ready = draft.choice !== null;
        reason = ready ? undefined : "先选一个服务";
        onPrimary = () => goPart("form");
      } else {
        title = draft.choice?.kind === "custom" ? "连接自定义服务" : `连接 ${draft.choiceName}`;
        hint = "填写 Key，选择要启用的模型。之后可在「模型」页修改。";
        body = (
          <div className={`${WIDE} ${FILL} flex flex-col gap-3`}>
            <ServiceForm draft={draft} allowAdvanced={false} />
          </div>
        );
        primary = "保存";
        ready = draft.problem === null;
        reason = draft.problem ?? undefined;
        busy = draft.saving;
        onPrimary = () => void saveService();
      }
      break;
    case "herder":
      title = "给主管选模型";
      hint = "主管会回答你、帮你开任务、跟进进度。它不会替你批准任何请求。";
      body = <HerderBody herder={herder} />;
      ready = herderRef !== undefined && herder.testing === null;
      reason = herderRef === undefined ? "先选一个模型" : undefined;
      break;
    case "done":
      title = herderRef === undefined ? "引导完成" : "准备好了";
      hint =
        herderRef === undefined
          ? "在「模型」页给主管选好模型，就能用桌宠派任务。"
          : "点击桌面上的桌宠，告诉主管你要做什么。在「任务」页可以查看进度。";
      body = <DoneBody />;
      primary = "进入 AgentHerd";
      onPrimary = finish;
      break;
  }

  const wide = step === "service" && part !== "list";

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready && !busy) onPrimary();
  };

  return (
    <div className="app-no-drag ah-fr fixed inset-0 z-30 flex flex-col bg-canvas text-ink">
      <div
        className={`app-drag flex shrink-0 items-center justify-end pr-[calc(1rem_+_var(--ah-titlebar-controls-width))] pl-4 ${
          isMac() ? "h-12" : "h-9"
        }`}
      >
        {step !== "done" && (
          <button
            type="button"
            onClick={finish}
            className="rounded-md px-2 py-1 text-ink-dim text-sm hover:bg-hover hover:text-ink-2"
          >
            跳过引导
          </button>
        )}
      </div>
      <form
        onSubmit={submit}
        className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 pb-8"
      >
        {step === "welcome" ? (
          <div className="ah-fr-step my-auto flex flex-col items-center gap-7 text-center">
            <Logo size={64} />
            <div className="flex flex-col items-center gap-3">
              <h1 className="font-semibold text-[length:calc(30px*var(--ah-font-scale))] text-ink tracking-[-0.6px]">
                欢迎使用 AgentHerd
              </h1>
              <p className="max-w-[400px] text-base text-ink-muted leading-6">
                点击桌宠，告诉主管你要做什么。主管会在这台电脑上安排 Agent
                执行任务，完成后告诉你结果。你也可以绑定飞书，随时跟进任务。
              </p>
            </div>
            <Button variant="primary" type="submit" className="mt-2 h-10 min-w-[200px] text-base">
              开始 <ArrowRight size={15} />
            </Button>
          </div>
        ) : (
          <div
            className={`my-auto flex w-full flex-col items-center py-4 ${wide ? "gap-5" : "gap-7"}`}
          >
            <Dots step={step} />
            <div
              key={`${step}/${part}`}
              className={`ah-fr-step flex w-full flex-col items-center ${wide ? "gap-5" : "gap-7"}`}
            >
              <Heading title={title} hint={hint} />
              {body}
            </div>
            <div className="ah-fr-actions flex w-full max-w-[320px] flex-col items-center gap-3">
              <div className="flex w-full gap-2">
                <Button className="h-10 flex-1 text-base" onClick={back} disabled={busy}>
                  返回
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  className="h-10 flex-[2] text-base"
                  disabled={!ready || busy}
                  title={reason}
                >
                  {busy && <Loader2 size={14} className="animate-spin" />}
                  {primary}
                </Button>
              </div>
              {step !== "done" && step !== "feishu" && (
                <button
                  type="button"
                  onClick={forward}
                  className="text-ink-dim text-sm hover:text-ink-2"
                >
                  稍后再说
                </button>
              )}
            </div>
          </div>
        )}
      </form>
    </div>
  );
}
