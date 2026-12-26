// 「添加设备」 on the 营地 (ADR 0132): the first computer names a sync server; the server's password
// makes a link; the other computer is given the link; both show six digits and the owner says on the
// first whether they are the same.

import type { DevicesView, PairingView, RemoteHost } from "@agentherd/host/api";
import { Check, Copy, Link2, Loader2, Plus } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Modal } from "../components/Modal";
import { Button, Field, Group, IconTile, inputClass, Row, Switch } from "../components/ui";
import { deviceProblem, digitsText, linkText } from "./device-texts";
import { changeDevices } from "./devices-call";

const GUIDE = "https://github.com/zszz3/AgentHerd/blob/main/packages/sync-server/README.zh-CN.md";

function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger-text text-md">
      {children}
    </p>
  );
}

function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2 text-ink-muted text-md">
      <Loader2 size={14} className="shrink-0 animate-spin" />
      {children}
    </p>
  );
}

function LinkToCopy({ link, until }: { link: string; until: number | undefined }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  const time = until === undefined ? undefined : new Date(until);
  const clock = time?.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return (
    <div className="flex flex-col gap-4">
      <ol className="list-decimal space-y-1 pl-5 text-ink text-md">
        <li>复制这个链接，发到另一台设备</li>
        <li>
          在那台设备上粘贴。电脑：营地的「添加设备」→「加入已有的设备」；手机：PokeBuddy
          的「设置」→「设备」
        </li>
        <li>回到这里核对数字</li>
      </ol>
      <div className="flex items-center gap-2">
        <input
          readOnly
          value={link}
          aria-label="添加设备的链接"
          onFocus={(e) => e.target.select()}
          className={`${inputClass} min-w-0 flex-1 font-mono text-sm`}
        />
        <Button variant="primary" onClick={() => void copy()}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "已复制" : "复制"}
        </Button>
      </div>
      <Waiting>
        等另一台设备粘贴链接。只能用一次{clock === undefined ? "" : `，${clock} 前有效`}。
      </Waiting>
    </div>
  );
}

function Digits({ pairing }: { pairing: PairingView }) {
  return (
    <div className="flex flex-col items-center gap-3 py-2 text-center">
      <output
        aria-label="核对数字"
        className="selectable font-mono font-semibold text-[40px] text-ink leading-tight tabular-nums"
      >
        {digitsText(pairing.digits ?? "")}
      </output>
      <p className="text-ink-muted text-md">
        {pairing.role === "first"
          ? `「${pairing.name}」上显示的数字和这里一样吗？`
          : `数字一样的话，在「${pairing.name}」上点「一样，加进来」。`}
      </p>
    </div>
  );
}

export function AddDevice({ view, onClose }: { view: DevicesView; onClose: () => void }) {
  const linked = view.state !== "off";
  const pairing = view.pairing;
  /** What the owner chose on a computer that is not connected to any other. */
  const [way, setWay] = useState<"first" | "join" | undefined>();
  /** Make a link as soon as the server is reached. */
  const [wanted, setWanted] = useState(false);
  const [address, setAddress] = useState("");
  /** Typed for each device; it is nowhere kept. */
  const [password, setPassword] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  /** The device that was just added, or the one this computer joined. */
  const [done, setDone] = useState<string | undefined>();
  const confirmed = useRef(false);
  /** Undefined until the owner touches the switch: on for a phone, off for anything else. */
  const [tasks, setTasks] = useState<boolean | undefined>();
  const shareTasks = tasks ?? pairing?.type === "phone";

  const change = async (run: (h: RemoteHost) => Promise<DevicesView>): Promise<boolean> => {
    setBusy(true);
    setProblem(undefined);
    const why = await changeDevices(run);
    setProblem(why);
    setBusy(false);
    return why === undefined;
  };

  useEffect(() => {
    if (!wanted || view.state !== "online") return;
    setWanted(false);
    setBusy(true);
    void changeDevices((h) => h.startPairing(password)).then((why) => {
      setBusy(false);
      setProblem(why);
      setPassword("");
    });
  }, [wanted, view.state, password]);

  // A pairing that is gone after a yes went well; one that did not stays as "failed".
  const before = useRef<PairingView | undefined>(undefined);
  useEffect(() => {
    const was = before.current;
    before.current = pairing;
    if (pairing !== undefined || was?.name === undefined) return;
    if (was.role === "second" ? linked : confirmed.current) setDone(was.name);
  }, [pairing, linked]);

  const close = () => {
    // A link keeps working while the owner walks to the other computer; anything else ends here.
    const waits = pairing?.step === "joining" || (pairing?.role === "first" && pairing.link);
    if (pairing !== undefined && !waits) void changeDevices((h) => h.cancelPairing());
    onClose();
  };

  const again = async () => {
    confirmed.current = false;
    setTasks(undefined);
    setDone(undefined);
    setProblem(undefined);
    if (pairing !== undefined) await changeDevices((h) => h.cancelPairing());
  };

  const confirm = (same: boolean) => {
    confirmed.current = same;
    void change((h) => h.confirmPairing(same, same && shareTasks)).then(
      (ok) => ok && !same && onClose(),
    );
  };

  const wrap = (body: ReactNode, footer?: ReactNode, description?: ReactNode) => (
    <Modal
      title="添加设备"
      onClose={close}
      {...(description === undefined ? {} : { description })}
      {...(footer === undefined ? {} : { footer })}
    >
      <div className="flex flex-col gap-4">
        {body}
        {problem !== undefined && <Problem>{problem}</Problem>}
      </div>
    </Modal>
  );

  if (done !== undefined)
    return wrap(
      <p className="flex items-center gap-2 text-ink text-md">
        <Check size={16} className="shrink-0 text-success-text" />
        已经和「{done}」连上，营地里多了一块草地。
      </p>,
      <>
        <Button onClick={() => void again()}>再加一台</Button>
        <Button variant="primary" onClick={onClose}>
          完成
        </Button>
      </>,
    );

  if (pairing?.step === "failed")
    return wrap(
      <Problem>{deviceProblem(pairing.problem ?? "over")}</Problem>,
      <Button variant="primary" onClick={() => void again()}>
        {pairing.role === "first" ? "重新生成链接" : "重新粘贴"}
      </Button>,
    );

  if (pairing?.step === "joining") return wrap(<Waiting>正在加入「{pairing.name}」…</Waiting>);

  if (pairing?.step === "compare")
    return wrap(
      <>
        <Digits pairing={pairing} />
        {pairing.role === "first" && (
          <Group>
            <Row
              title="让它看任务、给这台电脑派活"
              description="包括任务进度、汇报和等你批的事。以后可以在「设备」里改。"
              trailing={
                <Switch
                  label="让它看任务、给这台电脑派活"
                  checked={shareTasks}
                  disabled={busy}
                  onChange={setTasks}
                />
              }
            />
          </Group>
        )}
      </>,
      pairing.role === "first" ? (
        <>
          <Button disabled={busy} onClick={() => confirm(false)}>
            不一样
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => confirm(true)}>
            一样，加进来
          </Button>
        </>
      ) : (
        <Button onClick={close}>取消</Button>
      ),
    );

  if (pairing?.link !== undefined)
    return wrap(<LinkToCopy link={pairing.link} until={pairing.until} />);

  if (pairing !== undefined) return wrap(<Waiting>正在找那台电脑…</Waiting>);

  const passwordField = (
    <Field label="服务器密码" hint="装服务器时你自己设的。忘了可以在服务器上重设。">
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        autoComplete="off"
        className={inputClass}
      />
    </Field>
  );

  if (linked) {
    if (view.state === "offline")
      return wrap(<p className="text-ink-muted text-md">{linkText(view)}</p>);
    if (wanted || busy || view.state !== "online") return wrap(<Waiting>正在生成链接…</Waiting>);
    return wrap(
      <form
        id="new-link"
        onSubmit={(e) => {
          e.preventDefault();
          setProblem(undefined);
          if (password !== "") setWanted(true);
        }}
      >
        {passwordField}
      </form>,
      <Button variant="primary" type="submit" form="new-link" disabled={password === ""}>
        生成链接
      </Button>,
    );
  }

  if (way === "first") {
    const ready = address.trim() !== "" && password !== "" && !busy;
    const send = async () => {
      if (await change((h) => h.setSyncServer(address, password))) setWanted(true);
    };
    return wrap(
      <form
        id="sync-server"
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) void send();
        }}
      >
        <Field label="服务器地址">
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="https://1.2.3.4:8787/#cert=…"
            spellCheck={false}
            className={`${inputClass} font-mono`}
          />
        </Field>
        {passwordField}
      </form>,
      <>
        <Button onClick={() => setWay(undefined)}>返回</Button>
        <Button variant="primary" type="submit" form="sync-server" disabled={!ready}>
          {busy ? "正在连…" : "连接"}
        </Button>
      </>,
      <>
        设备之间的消息经过你自己的服务器，内容是加密的，服务器看不到。
        <a href={GUIDE} target="_blank" rel="noreferrer" className="text-accent-text">
          怎么装一个
        </a>
      </>,
    );
  }

  if (way === "join")
    return wrap(
      <form
        id="join-devices"
        onSubmit={(e) => {
          e.preventDefault();
          if (link.trim() !== "" && !busy) void change((h) => h.joinPairing(link));
        }}
      >
        <Field label="链接" hint="在已经连上的那台电脑上，点营地的「添加设备」就能拿到。">
          <input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="agentherd://pair?…"
            spellCheck={false}
            className={`${inputClass} font-mono`}
          />
        </Field>
      </form>,
      <>
        <Button onClick={() => setWay(undefined)}>返回</Button>
        <Button
          variant="primary"
          type="submit"
          form="join-devices"
          disabled={link.trim() === "" || busy}
        >
          下一步
        </Button>
      </>,
    );

  return wrap(
    <Group>
      <Row
        icon={
          <IconTile>
            <Plus size={16} strokeWidth={1.75} />
          </IconTile>
        }
        title="这是第一台"
        description="填同步服务器，再生成链接给别的设备"
      >
        <Button disabled={!view.ready} onClick={() => setWay("first")}>
          开始
        </Button>
      </Row>
      <Row
        icon={
          <IconTile>
            <Link2 size={16} strokeWidth={1.75} />
          </IconTile>
        }
        title="加入已有的设备"
        description="别的电脑已经连好了，把它给的链接贴过来"
      >
        <Button disabled={!view.ready} onClick={() => setWay("join")}>
          粘贴链接
        </Button>
      </Row>
    </Group>,
    undefined,
    "把你的电脑和手机连起来。",
  );
}
