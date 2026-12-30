// 「设备」 on the 营地: this computer's name, the other devices, removing one and leaving.

import type { DevicesView, RemoteHost } from "@agentherd/host/api";
import { Monitor, Smartphone } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Modal } from "../components/Modal";
import { Badge, Button, Dot, Group, IconTile, inputClass, Row, Switch } from "../components/ui";
import { digitsText, linkText, presenceText } from "./device-texts";
import { changeDevices } from "./devices-call";

const icon = (
  <IconTile>
    <Monitor size={16} strokeWidth={1.75} />
  </IconTile>
);

/** Not in a release before someone else reviewed its security (ADR 0138). */
const SIGNING = import.meta.env.DEV;

const phoneIcon = (
  <IconTile>
    <Smartphone size={16} strokeWidth={1.75} />
  </IconTile>
);

function OwnName({
  name,
  busy,
  onSave,
  onCancel,
}: {
  name: string;
  busy: boolean;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(name);
  return (
    <form
      className="flex min-h-12 items-center gap-2 px-4 py-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(text);
      }}
    >
      <input
        value={text}
        maxLength={60}
        aria-label="这台电脑的名字"
        placeholder="留空就用系统里的名字"
        onChange={(e) => setText(e.target.value)}
        className={`${inputClass} min-w-0 flex-1`}
      />
      <Button type="submit" variant="primary" disabled={busy}>
        保存
      </Button>
      <Button variant="ghost" onClick={onCancel}>
        取消
      </Button>
    </form>
  );
}

export function DevicesDialog({ view, onClose }: { view: DevicesView; onClose: () => void }) {
  const [naming, setNaming] = useState(false);
  /** The device the owner is asked about, or "self" for leaving. */
  const [asking, setAsking] = useState<string | undefined>();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const change = async (run: (h: RemoteHost) => Promise<DevicesView>) => {
    setBusy(true);
    const why = await changeDevices(run);
    setProblem(why);
    setBusy(false);
    setPassword("");
    if (why !== undefined) return;
    setAsking(undefined);
    setNaming(false);
  };

  const choose = (id: string | undefined) => {
    setAsking(id);
    setPassword("");
    setProblem(undefined);
  };

  const ask = (
    text: ReactNode,
    yes: string,
    run: (h: RemoteHost) => Promise<DevicesView>,
    /** Also asks for the server's password. */
    guarded = false,
  ) => (
    <form
      className="flex flex-col gap-2 bg-danger-soft px-4 py-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        void change(run);
      }}
    >
      <p className="text-danger-text text-sm">{text}</p>
      <div className="flex items-center justify-end gap-2">
        {guarded && (
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-label="服务器密码"
            placeholder="服务器密码"
            autoComplete="off"
            className={`${inputClass} min-w-0 flex-1`}
          />
        )}
        <Button
          type="submit"
          variant="danger"
          size="sm"
          disabled={busy || (guarded && password === "")}
        >
          {yes}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => choose(undefined)}>
          取消
        </Button>
      </div>
    </form>
  );

  const online = view.state === "online";
  return (
    <Modal
      title="设备"
      onClose={onClose}
      footer={
        <>
          <Button variant="danger" className="mr-auto" onClick={() => choose("self")}>
            退出
          </Button>
          <Button variant="primary" onClick={onClose}>
            完成
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Group>
          {naming ? (
            <OwnName
              name={view.self.name}
              busy={busy}
              onSave={(name) => void change((h) => h.nameDevice(name))}
              onCancel={() => setNaming(false)}
            />
          ) : (
            <Row
              icon={icon}
              title={view.self.name}
              description={
                <span className="flex items-center gap-1.5">
                  <Dot tone={online ? "green" : "amber"} />
                  {linkText(view)}
                </span>
              }
              trailing={
                <>
                  <Badge tone="blue">这台</Badge>
                  <Button size="sm" onClick={() => setNaming(true)}>
                    改名
                  </Button>
                </>
              }
            />
          )}
          {asking === "self" &&
            ask(
              "退出后这台电脑会忘掉其他设备。以后想再加入，要重新配对。任务和记忆都留着。",
              "确认退出",
              (h) => h.leaveDevices(),
            )}
        </Group>
        {view.devices.length > 0 && (
          <Group>
            {view.devices.map((d) => (
              <div key={d.id}>
                <Row
                  icon={d.type === "phone" ? phoneIcon : icon}
                  title={d.name}
                  description={
                    <span className="flex items-center gap-1.5">
                      <Dot tone={online && d.online ? "green" : "gray"} />
                      {[d.system, presenceText(d, online)]
                        .filter((part) => part !== "")
                        .join(" · ")}
                    </span>
                  }
                  trailing={
                    view.problem !== "removed" && (
                      <Button
                        size="sm"
                        disabled={!online}
                        title={online ? undefined : "要连上服务器才能移除"}
                        onClick={() => choose(d.id)}
                      >
                        移除
                      </Button>
                    )
                  }
                />
                {view.problem !== "removed" && (
                  <Row
                    className="pl-14"
                    description="能在它上面看任务、派活、停任务和审批"
                    trailing={
                      <Switch
                        label={`能在「${d.name}」上看任务、派活和审批`}
                        checked={d.tasks}
                        disabled={busy}
                        onChange={(on) => void change((h) => h.allowDeviceTasks(d.id, on))}
                      />
                    }
                  />
                )}
                {SIGNING && view.problem !== "removed" && d.tasks && (d.canSign || d.signs) && (
                  <Row
                    className="pl-14"
                    description="能在它上面用指纹或锁屏密码确认敏感操作"
                    trailing={
                      <Switch
                        label={`能在「${d.name}」上确认敏感操作`}
                        checked={d.signs}
                        disabled={busy || view.approvalSetup !== undefined}
                        onChange={(on) =>
                          void change((h) =>
                            on ? h.startApprovalSetup(d.id) : h.removeApprovalKey(d.id),
                          )
                        }
                      />
                    }
                  />
                )}
                {view.approvalSetup?.device === d.id && (
                  <div className="flex flex-col gap-2 px-4 py-2.5 pl-14">
                    {view.approvalSetup.digits === undefined ? (
                      <p className="text-ink-muted text-sm">在手机上打开 PokeBuddy，按提示继续。</p>
                    ) : (
                      <>
                        <output
                          aria-label="核对数字"
                          className="selectable font-mono font-semibold text-2xl text-ink tabular-nums"
                        >
                          {digitsText(view.approvalSetup.digits)}
                        </output>
                        <p className="text-ink-muted text-sm">手机上显示的数字和这里一样吗？</p>
                      </>
                    )}
                    <div className="flex items-center justify-end gap-2">
                      {view.approvalSetup.digits === undefined ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void change((h) => h.cancelApprovalSetup())}
                        >
                          取消
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => void change((h) => h.confirmApprovalSetup(false))}
                          >
                            不一样
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={busy}
                            onClick={() => void change((h) => h.confirmApprovalSetup(true))}
                          >
                            一样
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
                {asking === d.id &&
                  ask(
                    "移除后它就断开了，再也收不到新消息。其他设备照常连着，不用重新配对。",
                    "确认移除",
                    (h) => h.removeDevice(d.id, password),
                    true,
                  )}
              </div>
            ))}
          </Group>
        )}
        {problem !== undefined && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger-text text-md">
            {problem}
          </p>
        )}
      </div>
    </Modal>
  );
}
