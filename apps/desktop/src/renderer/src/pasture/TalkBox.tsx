// The box at the bottom of the 营地. Nobody chosen: what happened lately, the ones that wait
// first. Someone chosen: they stand in the box and talk, with their buttons and an input.

import type { DevicesView, PetView } from "@agentherd/host/api";
import { CornerDownLeft, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { RISK_LABEL, stageLabel } from "../components/labels";
import { Markdown } from "../components/Markdown";
import { TaskTranscript } from "../components/TaskTranscript";
import { Badge, Button } from "../components/ui";
import { plainText } from "../markdown";
import type { ItemSummary, Task } from "../store";
import { answerItem, stopTask, tellHerder, tellTask } from "../task-actions";
import {
  canStopTask,
  isRealProject,
  itemActionsFromPet,
  taskDurationText,
  taskTimeLabel,
} from "../tasks";
import { presenceText } from "./device-texts";
import { fitsRow, landPaths, moodOf, type RecentRow } from "./layout";
import { AnimalFigure, AnimalPicture } from "./PastureMap";
import { type Animal, animalOf, spriteOf } from "./sprites";

/** The buttons of an open approval. */
function Answers({ item, pet }: { item: ItemSummary; pet: PetView | undefined }) {
  const [busy, setBusy] = useState<string | undefined>();
  const live = itemActionsFromPet(pet, item.id);
  if (live === undefined)
    return <span className="text-ink-muted text-sm">请在对应的审批卡片上处理</span>;
  return live.options.map((o) => {
    const primary = o.action === "allow" || o.action === "allow-all";
    return (
      <Button
        key={o.action}
        variant={primary ? "primary" : "secondary"}
        disabled={busy !== undefined || pet?.connected === false}
        onClick={(e) => {
          e.stopPropagation();
          setBusy(o.action);
          void answerItem(live.target, o.action, o.label).finally(() => setBusy(undefined));
        }}
      >
        {busy === o.action ? "处理中…" : o.label}
      </Button>
    );
  });
}

function Command({ item }: { item: ItemSummary }) {
  return (
    <code className="selectable break-all font-mono text-ink text-sm">
      {item.body === "" ? item.title : item.body}
    </code>
  );
}

export function RecentList({
  rows,
  pet,
  onChoose,
}: {
  rows: readonly RecentRow[];
  pet: PetView | undefined;
  onChoose: (id: string) => void;
}) {
  if (rows.length === 0)
    return (
      <div className="flex h-full items-center justify-center text-ink-muted text-md">
        还没有任务。点主管，跟它说要做什么，它会叫来合适的 Agent。
      </div>
    );
  return (
    <ul className="h-full overflow-y-auto py-1">
      {rows.map(({ task, item }) => {
        const animal = animalOf(task.agent);
        const waits = item !== undefined || task.stage === "needs-owner";
        // The owner allows only what they can read whole; a long command opens first.
        const answerHere = item !== undefined && fitsRow(item);
        return (
          <li
            key={task.id}
            className={`flex min-h-[42px] items-center gap-3 px-4 hover:bg-hover ${waits ? "pasture-waits" : ""}`}
          >
            <button
              type="button"
              onClick={() => onChoose(task.id)}
              className="flex min-w-0 flex-1 items-center gap-3 self-stretch text-left"
            >
              <AnimalPicture
                animal={animal}
                width={46}
                height={36}
                size={spriteOf(animal).scale === 4 ? 2.7 : 1.7}
              />
              <span className="w-[160px] shrink-0 truncate font-semibold text-ink text-md">
                {task.title}
              </span>
              <span className="min-w-0 flex-1 truncate text-ink-muted text-md">
                {item === undefined ? (
                  plainText(task.lastReport) || stageLabel(task).text
                ) : answerHere ? (
                  <>
                    想运行 <Command item={item} />
                  </>
                ) : (
                  `${item.title}，点开看完整内容`
                )}
              </span>
            </button>
            {answerHere ? (
              <span className="flex shrink-0 gap-1.5">
                <Answers item={item} pet={pet} />
              </span>
            ) : (
              <span className="shrink-0 text-ink-muted text-sm tabular-nums">
                {waits ? "等你" : taskTimeLabel(task.updatedAt)}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const plot = landPaths(76, 146, 66, 18);

function Portrait({ animal, mood }: { animal: Animal; mood: ReturnType<typeof moodOf> }) {
  return (
    <svg
      width={152}
      height={176}
      viewBox="0 0 152 176"
      aria-hidden="true"
      className="hidden shrink-0 self-end min-[900px]:block"
    >
      <g shapeRendering="crispEdges">
        <path d={plot.shade} className="pasture-shade" />
        <path d={plot.ground} className="pasture-ground" />
      </g>
      <AnimalFigure
        animal={animal}
        x={76}
        y={150}
        size={spriteOf(animal).scale === 4 ? 8 : animal === "herder" ? 5 : 6}
        mood={mood}
      />
    </svg>
  );
}

function SayInput({
  placeholder,
  onSend,
}: {
  placeholder: string;
  onSend: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const send = async () => {
    const said = text.trim();
    if (said === "" || sending) return;
    setSending(true);
    if (await onSend(said)) setText("");
    setSending(false);
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      className="mt-auto flex h-9 shrink-0 items-center bg-inset pr-1 focus-within:outline-2 focus-within:outline-line-focus"
    >
      <input
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // Enter that picks a word of a Chinese input method does not send.
          if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-full min-w-0 flex-1 bg-transparent px-3 text-ink text-md placeholder:text-ink-placeholder focus:outline-none"
      />
      <Button
        type="submit"
        variant="ghost"
        aria-label="发送"
        title="发送"
        disabled={text.trim() === "" || sending}
      >
        <CornerDownLeft size={16} />
      </Button>
    </form>
  );
}

function TalkBox({
  animal,
  mood,
  name,
  about,
  badge,
  actions,
  onClose,
  children,
  input,
}: {
  animal: Animal;
  mood: ReturnType<typeof moodOf>;
  name: string;
  about: string;
  badge: ReactNode;
  actions: ReactNode;
  onClose: () => void;
  children: ReactNode;
  input?: ReactNode;
}) {
  return (
    <div className="flex h-full gap-4 px-5 py-4">
      <Portrait animal={animal} mood={mood} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex shrink-0 items-center gap-2">
          <h2 className="truncate font-semibold text-ink text-lg">{name}</h2>
          {badge}
          <span className="min-w-0 truncate text-ink-muted text-sm">{about}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {actions}
            <Button
              variant="ghost"
              size="sm"
              aria-label="返回全部"
              title="返回全部"
              onClick={onClose}
            >
              <X size={14} />
            </Button>
          </span>
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">{children}</div>
        {input}
      </div>
    </div>
  );
}

export function TaskTalk({
  task,
  items,
  pet,
  onClose,
}: {
  task: Task;
  /** The open requests of this task. */
  items: readonly ItemSummary[];
  pet: PetView | undefined;
  onClose: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [reading, setReading] = useState(false);
  const waits = items.length > 0 || task.stage === "needs-owner";
  const stage = stageLabel(task);
  const ended = task.stage === "done" || task.stage === "failed";
  const about = [
    task.agent,
    isRealProject(task.project) ? task.project : "",
    ended ? taskTimeLabel(task.updatedAt) : taskDurationText(task),
  ];
  const stop = async () => {
    setStopping(true);
    await stopTask(task.id, task.title);
    setStopping(false);
    setConfirming(false);
  };
  return (
    <>
      <TalkBox
        animal={animalOf(task.agent)}
        mood={moodOf(task, items)}
        name={task.title}
        about={about.filter((part) => part !== "").join(" · ")}
        badge={<Badge tone={waits ? "amber" : stage.tone}>{waits ? "等你处理" : stage.text}</Badge>}
        onClose={onClose}
        actions={
          <>
            {canStopTask(task) &&
              (confirming ? (
                <>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={stopping}
                    onClick={() => void stop()}
                  >
                    {stopping ? "停止中…" : "确认停止"}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                    取消
                  </Button>
                </>
              ) : (
                <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
                  停止任务
                </Button>
              ))}
            <Button variant="ghost" size="sm" onClick={() => setReading(true)}>
              完整对话
            </Button>
          </>
        }
        input={
          <SayInput
            placeholder={ended ? "接着让它做…" : "跟它说一句…"}
            onSend={(text) => tellTask(task.id, text)}
          />
        }
      >
        {task.lastReport === "" && items.length === 0 ? (
          <p className="text-ink-muted text-md">
            {task.stage === "queued"
              ? "在排队，还没开始。"
              : "还没有汇报，点「完整对话」看它在做什么。"}
          </p>
        ) : (
          task.lastReport !== "" && (
            <Markdown
              text={task.lastReport}
              className="selectable text-ink text-md leading-relaxed"
            />
          )
        )}
        {items.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center gap-2">
            <Badge tone={RISK_LABEL[item.risk].tone}>{RISK_LABEL[item.risk].text}</Badge>
            <span className="max-h-24 min-w-0 overflow-y-auto whitespace-pre-wrap bg-inset px-2.5 py-1.5">
              <Command item={item} />
            </span>
            <Answers item={item} pet={pet} />
          </div>
        ))}
      </TalkBox>
      {reading && <TaskTranscript task={task} onClose={() => setReading(false)} />}
    </>
  );
}

/** Another device's Herder. What it works on is not shared yet (P1-c), and the box says so. */
export function DeviceTalk({
  device,
  reached,
  onManage,
  onClose,
}: {
  device: DevicesView["devices"][number];
  /** This computer is connected itself, so it knows who is online. */
  reached: boolean;
  onManage: () => void;
  onClose: () => void;
}) {
  return (
    <TalkBox
      animal="herder"
      mood={device.online ? "resting" : "stuck"}
      name={`${device.name} 的主管`}
      about={device.system}
      badge={<Badge tone={device.online ? "green" : "gray"}>{presenceText(device, reached)}</Badge>}
      onClose={onClose}
      actions={
        <Button variant="ghost" size="sm" onClick={onManage}>
          管理设备
        </Button>
      }
    >
      <p className="text-ink text-md leading-relaxed">
        {!reached
          ? "你这台电脑没连上同步服务器，连上才知道我在不在。"
          : device.online
            ? "我在这台设备上，已经和你这边连上了。"
            : "这台设备现在没连上，联网后会自己回来。"}
      </p>
      <p className="text-ink-muted text-md">
        它上面的任务暂时看不到，也还不能从这里派活，要到那台设备上操作。
      </p>
    </TalkBox>
  );
}

export function HerderTalk({
  pet,
  on,
  busy,
  onDetails,
  onClose,
}: {
  pet: PetView | undefined;
  on: boolean;
  /** It works on an answer. */
  busy: boolean;
  onDetails: () => void;
  onClose: () => void;
}) {
  const history = pet?.history ?? [];
  const said = history.findLast((line) => line.kind === "say");
  const asked = history.findLast((line) => line.kind === "owner");
  return (
    <TalkBox
      animal="herder"
      mood={!on ? "stuck" : busy ? "busy" : "resting"}
      name="主管"
      about="这台电脑"
      badge={
        <Badge tone={!on ? "amber" : busy ? "blue" : "green"}>
          {!on ? "没启动" : busy ? "在想" : "在线"}
        </Badge>
      }
      onClose={onClose}
      actions={
        <Button variant="ghost" size="sm" onClick={onDetails}>
          看它做了什么
        </Button>
      }
      input={<SayInput placeholder="跟主管说…" onSend={tellHerder} />}
    >
      {asked !== undefined && (
        <p className="truncate text-ink-muted text-sm">你：{plainText(asked.text)}</p>
      )}
      {busy || said === undefined ? (
        <p className="text-ink-muted text-md">
          {busy ? "正在想…" : "跟我说要做什么，我来叫合适的 Agent。"}
        </p>
      ) : (
        <Markdown text={said.text} className="selectable text-ink text-md leading-relaxed" />
      )}
    </TalkBox>
  );
}
