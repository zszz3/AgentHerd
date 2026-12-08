// Right slide-over inspector drawer for 应用连接: renders detailed configuration, capabilities,
// approval boundaries, inline QR (WeCom), local path (Obsidian), and actions for the selected item.

import type {
  DanjuanView,
  DingTalkView,
  LarkView,
  RemoteHost,
  SocialView,
  WecomView,
} from "@agentherd/host/api";
import { Activity, Check, Link2, Loader2, LogOut, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Badge, Button, inputClass, Switch } from "../../components/ui";
import {
  type DrawerTarget,
  LARK_ABILITIES,
  LARK_SIGN_OUT_CONFIRM,
  type LarkArea,
  larkAreas,
  SOCIAL_ABILITIES,
  SOCIAL_WATCH_LABELS,
  WECOM_LOGOUT_FAILED,
} from "../../connections";
import { isMac } from "../../platform";
import { call, errorText, host, useApp } from "../../store";
import { ActionsCard } from "./ConnectionActions";
import {
  ComposioDrawer,
  DanjuanDrawer,
  FeedsDrawer,
  PluginDrawer,
  WestockDrawer,
} from "./ConnectionDrawerExtras";
import { CapabilitiesCard, ConnectionTile, CopyablePrompt, DrawerShell } from "./ConnectionPieces";

function SocialDrawer({
  social,
  onConnect,
  onClose,
}: {
  social: SocialView;
  onConnect: (social: SocialView) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; message: string }>();
  const ready = social.state === "ready";
  const expired = social.state === "signed-out" && social.enabled;
  const failed = social.state === "failed";

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setTested(undefined);
    await fn();
    setBusy(false);
  };
  const test = () =>
    run(async () => {
      const res = await call((h) => h.testSocial(social.platform));
      if (res === undefined) return;
      useApp.setState({ socials: res.socials });
      setTested({ ok: res.ok, message: res.message });
    });
  const disconnect = () =>
    run(async () => {
      await call((h) => h.socialLogout(social.platform));
      const next = await call((h) => h.disableSocial(social.platform));
      if (next !== undefined) useApp.setState({ socials: next });
      useApp.getState().toast(`已断开${social.name}`, "info");
    });
  const reconnect = () =>
    run(async () => {
      await call((h) => h.socialLogout(social.platform));
      onConnect(social);
    });

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile
            tile={social.name.slice(0, 1)}
            tone={ready ? "green" : failed ? "red" : expired ? "amber" : "gray"}
            size="lg"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">{social.name}</h2>
              {ready ? (
                <Badge tone="green">
                  已连接{social.account !== undefined ? ` · ${social.account}` : ""}
                </Badge>
              ) : failed ? (
                <Badge tone="red">出错</Badge>
              ) : expired ? (
                <Badge tone="amber">登录失效</Badge>
              ) : social.state === "starting" ? (
                <Badge tone="blue">准备中</Badge>
              ) : (
                <Badge>未连接</Badge>
              )}
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">本机模拟浏览器会话 · 扫码登录</p>
          </div>
        </div>
      }
      body={
        <>
          {expired && (
            <div className="rounded-lg bg-warning-soft px-3 py-2 text-warning-text text-xs leading-relaxed">
              本机登录态已过期，重新扫码即可恢复访问与通知提醒。
            </div>
          )}
          {failed && social.problem !== undefined && (
            <div className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs leading-relaxed">
              {social.problem}
            </div>
          )}
          {tested !== undefined && (
            <div
              className={`rounded-lg px-3 py-2 text-xs leading-relaxed ${
                tested.ok ? "bg-success-soft text-success-text" : "bg-danger-soft text-danger-text"
              }`}
            >
              {tested.message}
            </div>
          )}

          {ready ? (
            <ActionsCard
              connection={{ kind: "social", platform: social.platform }}
              example={SOCIAL_ABILITIES[social.platform].example}
            />
          ) : (
            <CapabilitiesCard spec={SOCIAL_ABILITIES[social.platform]} />
          )}

          {ready && (
            <div className="flex items-center justify-between gap-3 rounded-card border border-line bg-surface p-4">
              <div className="min-w-0">
                <div className="font-medium text-ink text-sm">
                  告诉我{SOCIAL_WATCH_LABELS[social.platform].mentions}
                </div>
                <div className="mt-0.5 text-ink-muted text-xs">
                  每 20 分钟左右检查一次；赞和新增关注不会打扰你。
                </div>
              </div>
              <Switch
                label={`${social.name}${SOCIAL_WATCH_LABELS[social.platform].mentions}`}
                checked={social.watch.mentions}
                onChange={(value) =>
                  void call((h) => h.setSocialWatch(social.platform, "mentions", value)).then(
                    (next) => next && useApp.setState({ socials: next }),
                  )
                }
              />
            </div>
          )}

          <p className="text-ink-muted text-xs leading-relaxed">
            {ready
              ? "登录信息仅保存在这台电脑上。"
              : "登录信息仅保存在这台电脑上；发帖、评论、回复、点赞默认先请你确认，连上后可以逐项改。"}
          </p>
        </>
      }
      footer={
        ready ? (
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>
              <LogOut size={12} />
              断开连接
            </Button>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={busy} onClick={() => void test()}>
                {busy ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
                测试连接
              </Button>
              <Button size="sm" disabled={busy} onClick={() => void reconnect()}>
                <RefreshCw size={12} />
                重新扫码
              </Button>
            </div>
          </>
        ) : (
          <>
            {social.enabled ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>
                断开
              </Button>
            ) : (
              <span />
            )}
            <Button variant="primary" size="sm" disabled={busy} onClick={() => onConnect(social)}>
              <Link2 size={12} />
              {expired ? "重新扫码连接" : "扫码连接"}
            </Button>
          </>
        )
      }
    />
  );
}

/** One labelled line of a drawer card: a muted label on the left, the fact on the right. */
function DrawerFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span className="w-14 shrink-0 text-ink-muted">{label}</span>
      <div className="selectable min-w-0 flex-1 text-ink-2 leading-relaxed">{children}</div>
    </div>
  );
}

function LarkDrawer({
  lark,
  onConnect,
  onGrant,
  onClose,
}: {
  lark: LarkView;
  onConnect: (lark: LarkView) => void;
  onGrant: (areas: LarkArea[]) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; message: string }>();
  const ready = lark.state === "ready";

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setTested(undefined);
    await fn();
    setBusy(false);
  };
  const test = () =>
    run(async () => {
      const res = await call((h) => h.testLark());
      if (res === undefined) return;
      useApp.setState({ lark: res.lark });
      setTested({ ok: res.ok, message: res.message });
    });
  const signOut = () =>
    run(async () => {
      const next = await call((h) => h.logoutLark());
      if (next !== undefined) useApp.setState({ lark: next });
    });
  const logout = () => {
    if (!window.confirm(LARK_SIGN_OUT_CONFIRM)) return;
    void signOut().then(() => useApp.getState().toast("已退出飞书登录", "info"));
  };
  const areas = ready ? larkAreas(lark.granted) : undefined;

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile
            tile="飞"
            tone={ready ? "green" : lark.state === "failed" ? "red" : "gray"}
            size="lg"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">飞书</h2>
              {ready ? (
                <Badge tone="green">
                  已连接{lark.account !== undefined ? ` · ${lark.account}` : ""}
                </Badge>
              ) : lark.state === "installing" ? (
                <Badge tone="blue">安装中</Badge>
              ) : lark.state === "failed" ? (
                <Badge tone="red">出错</Badge>
              ) : (
                <Badge>{lark.state === "missing" ? "未安装" : "未连接"}</Badge>
              )}
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">任务里的 Agent 用你的身份读写飞书</p>
          </div>
        </div>
      }
      body={
        <>
          {lark.state === "failed" && lark.problem !== undefined && (
            <div className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs">
              {lark.problem}
            </div>
          )}
          {tested !== undefined && (
            <div
              className={`rounded-lg px-3 py-2 text-xs ${
                tested.ok ? "bg-success-soft text-success-text" : "bg-danger-soft text-danger-text"
              }`}
            >
              {tested.message}
            </div>
          )}
          {ready && (
            <div className="space-y-2.5 rounded-card border border-line bg-surface p-4 text-xs">
              <DrawerFact label="账号">{lark.account ?? "已登录"}</DrawerFact>
              {areas !== undefined && (
                <DrawerFact label="授权范围">
                  {areas.names.join("、")}
                  {areas.missing.length > 0 && (
                    <div className="mt-1.5 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        {areas.missing.map((area) => (
                          <span key={area.domain} className="inline-flex items-center gap-1">
                            <span className="text-ink-muted">{area.name}</span>
                            <Button
                              variant="link"
                              size="sm"
                              disabled={busy}
                              onClick={() => onGrant([area])}
                            >
                              授权
                            </Button>
                          </span>
                        ))}
                      </div>
                      <div className="text-ink-muted">只补这一项，已经授权的不受影响。</div>
                    </div>
                  )}
                </DrawerFact>
              )}
              <DrawerFact label="用的是">
                本机的 lark-cli{lark.version !== undefined ? ` ${lark.version}` : ""}
                ，终端和其他工具里用的也是它
              </DrawerFact>
            </div>
          )}
          {ready ? (
            <ActionsCard
              connection={{ kind: "lark" }}
              title="Agent 用飞书时"
              example={LARK_ABILITIES.example}
              refresh={(lark.granted ?? []).join(",")}
            />
          ) : (
            <CapabilitiesCard spec={LARK_ABILITIES} />
          )}
          <p className="text-ink-muted text-xs leading-relaxed">
            跟主管聊天用的飞书机器人是另一项设置，在「设置 › 飞书」。
          </p>
        </>
      }
      footer={
        ready ? (
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={logout}>
              <LogOut size={12} />
              退出登录
            </Button>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={busy} onClick={() => void test()}>
                {busy ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
                测试连接
              </Button>
            </div>
          </>
        ) : (
          <>
            <span />
            <Button
              variant="primary"
              size="sm"
              disabled={busy || lark.state === "installing"}
              onClick={() => onConnect(lark)}
            >
              <Link2 size={12} />
              扫码授权
            </Button>
          </>
        )
      }
    />
  );
}

function WecomDrawer({
  view,
  busy,
  error,
  onRun,
  onClose,
}: {
  view: WecomView | undefined;
  busy: boolean;
  error: string;
  onRun: (req: (h: RemoteHost) => Promise<WecomView>, failMessage: string) => void;
  onClose: () => void;
}) {
  const state = view?.state;
  const connected = state === "connected";
  const connecting = state === "connecting";
  const failed = state === "failed";
  const logoutFailed = failed && view?.error === WECOM_LOGOUT_FAILED;
  const qr = connecting && !busy ? view?.qr : undefined;

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile
            tile="企"
            tone={connected ? "green" : failed ? "amber" : connecting ? "blue" : "gray"}
            size="lg"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">企业微信</h2>
              <Badge tone={connected ? "green" : failed ? "amber" : connecting ? "blue" : "gray"}>
                {state === undefined
                  ? error !== ""
                    ? "未能读取"
                    : "读取中…"
                  : connected
                    ? "已连接"
                    : connecting
                      ? "等待授权"
                      : failed
                        ? "连接失败"
                        : "未连接"}
              </Badge>
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">不读取聊天记录 · 写入默认先问你</p>
          </div>
        </div>
      }
      body={
        <>
          {error !== "" && (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs"
            >
              {error}
            </p>
          )}
          {failed && error === "" && (
            <p
              role="status"
              className="rounded-lg bg-warning-soft px-3 py-2 text-warning-text text-xs"
            >
              {logoutFailed ? WECOM_LOGOUT_FAILED : "无法连接企业微信，请检查网络后重新扫码。"}
            </p>
          )}
          {connecting && (
            <div className="flex flex-col items-center gap-3 rounded-card border border-line bg-surface p-5 text-center">
              {qr !== undefined ? (
                <img
                  src={qr}
                  alt="企业微信登录二维码"
                  width={192}
                  height={192}
                  draggable={false}
                  className="h-44 w-44 rounded-lg border border-line bg-white object-contain p-2"
                />
              ) : (
                <Loader2 size={22} className="animate-spin text-ink-muted" />
              )}
              <p role="status" className="text-ink-muted text-xs">
                {busy
                  ? "正在取消登录…"
                  : qr === undefined
                    ? "正在等待企业微信响应…"
                    : "请用企业微信扫描二维码，并在手机上确认授权。"}
              </p>
            </div>
          )}
          {connected && view !== undefined && (
            <div className="space-y-2 rounded-card border border-line bg-surface p-4">
              <div className="font-semibold text-ink-2 text-xs">已授权工具</div>
              {view.capabilities.length > 0 ? (
                <div className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-inset">
                  {view.capabilities.map((c) => (
                    <div key={c.id} className="flex items-center justify-between px-3 py-2 text-xs">
                      <span className="font-medium text-ink">{c.name}</span>
                      <Badge tone="green">支持 {c.toolCount} 个工具</Badge>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-ink-muted text-xs">
                  没有可用工具，请在企业微信检查已授予的权限。
                </p>
              )}
            </div>
          )}
          {connected && view !== undefined && (
            <ActionsCard
              connection={{ kind: "wecom" }}
              refresh={view.capabilities.map((c) => `${c.id}:${c.toolCount}`).join(",")}
            />
          )}
          <div className="space-y-1.5 rounded-card border border-line bg-surface p-4">
            <div className="font-semibold text-ink-2 text-xs">安全边界</div>
            <p className="text-ink-2 text-xs leading-relaxed">
              Agent 只能使用你在企业微信授权的工具，不读取聊天记录。企业微信不能控制
              AgentHerd；要先问你的操作，会在飞书等你确认。
            </p>
          </div>
        </>
      }
      footer={
        connected || logoutFailed ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onRun((h) => h.disconnectWecom(), "无法断开企业微信连接，请重试。")}
            >
              {logoutFailed ? "重试断开" : "断开连接"}
            </Button>
            <span />
          </>
        ) : connecting ? (
          <>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => onRun((h) => h.cancelWecomLogin(), "无法取消企业微信登录，请重试。")}
            >
              取消登录
            </Button>
            <span />
          </>
        ) : (
          <>
            {error !== "" ? (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => onRun((h) => h.wecom(), "无法读取企业微信连接，请重试。")}
              >
                检查状态
              </Button>
            ) : (
              <span />
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={busy || state === undefined}
              onClick={() => onRun((h) => h.startWecomLogin(), "无法发起企业微信登录，请重试。")}
            >
              {busy ? "正在连接…" : failed ? "重新扫码" : "扫码登录"}
            </Button>
          </>
        )
      }
    />
  );
}

function DingTalkDrawer({
  view,
  busy,
  problem,
  onRun,
  onClose,
}: {
  view: DingTalkView | undefined;
  busy: boolean;
  problem: string;
  onRun: (req: (h: RemoteHost) => Promise<DingTalkView>) => void;
  onClose: () => void;
}) {
  const state = view?.state;
  const connected = state === "connected";
  const connecting = state === "connecting";
  const failed = state === "failed";
  const error = view?.error;
  const hasFailure = failed || error !== undefined;
  const identity = [view?.userName, view?.corpName].filter(Boolean).join(" · ");

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile
            tile="钉"
            tone={connected ? "green" : hasFailure ? "amber" : connecting ? "blue" : "gray"}
            size="lg"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">钉钉</h2>
              <Badge
                tone={connected ? "green" : hasFailure ? "amber" : connecting ? "blue" : "gray"}
              >
                {connected
                  ? "已连接"
                  : hasFailure
                    ? "连接失败"
                    : connecting
                      ? "等待授权"
                      : state === "unavailable"
                        ? "不可用"
                        : "未连接"}
              </Badge>
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">
              {connected && identity !== "" ? identity : "日程、文档、群聊和 AI 听记"}
            </p>
          </div>
        </div>
      }
      body={
        <>
          {(problem !== "" || error !== undefined) && (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs"
            >
              {problem || error}
            </p>
          )}
          {connecting && (
            <p
              role="status"
              className="rounded-lg bg-accent-soft px-3 py-2 text-accent-text text-xs"
            >
              请在浏览器打开的钉钉授权页用手机钉钉扫码，然后选择组织。
            </p>
          )}
          {connected && view !== undefined && view.capabilities.length > 0 && (
            <div className="space-y-2 rounded-card border border-line bg-surface p-4">
              <div className="font-semibold text-ink-2 text-xs">已授权能力</div>
              <div className="flex flex-wrap gap-1.5">
                {view.capabilities.map((c) => (
                  <Badge key={c.id}>{c.name}</Badge>
                ))}
              </div>
            </div>
          )}
          {connected && view !== undefined && (
            <ActionsCard
              connection={{ kind: "dingtalk" }}
              refresh={view.capabilities.map((c) => c.id).join(",")}
            />
          )}
          <div className="space-y-1.5 rounded-card border border-line bg-surface p-4">
            <div className="font-semibold text-ink-2 text-xs">安全边界</div>
            <p className="text-ink-2 text-xs leading-relaxed">
              Agent 只能在任务中使用已授权的钉钉能力。发群消息、新建日程或文档，默认先在飞书问你，
              {connected ? "可以在上面逐项改。" : "连上后可以逐项改。"}
            </p>
          </div>
        </>
      }
      footer={
        state === "disconnected" ? (
          <>
            {problem !== "" ? (
              <Button size="sm" disabled={busy} onClick={() => onRun((h) => h.dingtalk())}>
                检查状态
              </Button>
            ) : (
              <span />
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => onRun((h) => h.startDingTalkLogin())}
            >
              <Link2 size={12} />
              连接
            </Button>
          </>
        ) : connecting ? (
          <>
            <Button size="sm" disabled={busy} onClick={() => onRun((h) => h.cancelDingTalkLogin())}>
              取消授权
            </Button>
            <span />
          </>
        ) : connected || failed ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onRun((h) => h.disconnectDingTalk())}
            >
              {failed ? "清除连接" : "断开连接"}
            </Button>
            <span />
          </>
        ) : (
          <span />
        )
      }
    />
  );
}

function ObsidianDrawer({ onClose }: { onClose: () => void }) {
  const saved = useApp((s) => s.status?.obsidianVault) ?? "";
  const [path, setPath] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [done, setDone] = useState(false);

  useEffect(() => setPath(saved), [saved]);

  const save = async (nextPath: string) => {
    setBusy(true);
    setProblem(undefined);
    setDone(false);
    try {
      const status = await host().updateSettings({ obsidianVault: nextPath.trim() });
      useApp.setState({ status });
      setDone(true);
      useApp
        .getState()
        .toast(nextPath.trim() === "" ? "已清除 Obsidian 路径" : "已保存 Obsidian 路径", "info");
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const isSet = saved !== "";
  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile tile="Ob" tone={isSet ? "green" : "gray"} size="lg" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">Obsidian</h2>
              <Badge tone={isSet ? "green" : "gray"}>{isSet ? "已设置" : "未设置"}</Badge>
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">本机目录（无需登录）</p>
          </div>
        </div>
      }
      body={
        <div className="space-y-3 rounded-card border border-line bg-surface p-4">
          <div className="font-semibold text-ink-2 text-xs">本地笔记库目录</div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save(path);
            }}
          >
            <input
              className={`${inputClass} font-mono`}
              value={path}
              spellCheck={false}
              placeholder={
                isMac() ? "/Users/你/Documents/我的笔记库" : "C:\\Users\\你\\Documents\\我的笔记库"
              }
              onChange={(e) => {
                setPath(e.target.value);
                setDone(false);
              }}
            />
          </form>
          {problem !== undefined && <p className="text-danger-text text-xs">{problem}</p>}
          {done && problem === undefined && (
            <div className="flex items-center gap-1 text-success-text text-xs">
              <Check size={12} />
              {isSet ? "已保存路径" : "已清除路径"}
            </div>
          )}
          <CopyablePrompt text="把刚才的调研总结整理成 Markdown 存进 Obsidian" />
        </div>
      }
      footer={
        <>
          {isSet ? (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void save("")}>
              清除路径
            </Button>
          ) : (
            <span />
          )}
          <Button
            variant="primary"
            size="sm"
            disabled={busy || path.trim() === saved}
            onClick={() => void save(path)}
          >
            {busy && <Loader2 size={12} className="animate-spin" />}
            保存路径
          </Button>
        </>
      }
    />
  );
}

/** Right slide-over inspector drawer mounted inside the Connections full-card workspace. */
export function ConnectionDrawer({
  target,
  wecom,
  wecomBusy,
  wecomError,
  onWecomRun,
  dingtalk,
  dingtalkBusy,
  dingtalkProblem,
  onDingTalkRun,
  onOpenSocialModal,
  onOpenLarkModal,
  onGrantLark,
  onOpenDanjuanModal,
  onManageComposioKey,
  onClose,
}: {
  target: DrawerTarget;
  wecom: WecomView | undefined;
  wecomBusy: boolean;
  wecomError: string;
  onWecomRun: (req: (h: RemoteHost) => Promise<WecomView>, failMessage: string) => void;
  dingtalk: DingTalkView | undefined;
  dingtalkBusy: boolean;
  dingtalkProblem: string;
  onDingTalkRun: (req: (h: RemoteHost) => Promise<DingTalkView>) => void;
  onOpenSocialModal: (social: SocialView) => void;
  onOpenLarkModal: (lark: LarkView) => void;
  /** Ask for only these 飞书 areas on top of the current sign-in. */
  onGrantLark: (areas: LarkArea[]) => void;
  onOpenDanjuanModal: (danjuan: DanjuanView) => void;
  onManageComposioKey: () => void;
  onClose: () => void;
}) {
  const socials = useApp((s) => s.socials);
  const lark = useApp((s) => s.lark);
  const plugins = useApp((s) => s.plugins);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const renderBody = () => {
    switch (target.kind) {
      case "social": {
        const social = socials?.find((s) => s.platform === target.platform);
        return social !== undefined ? (
          <SocialDrawer social={social} onConnect={onOpenSocialModal} onClose={onClose} />
        ) : null;
      }
      case "lark":
        return lark !== undefined ? (
          <LarkDrawer
            lark={lark}
            onConnect={onOpenLarkModal}
            onGrant={onGrantLark}
            onClose={onClose}
          />
        ) : null;
      case "wecom":
        return (
          <WecomDrawer
            view={wecom}
            busy={wecomBusy}
            error={wecomError}
            onRun={onWecomRun}
            onClose={onClose}
          />
        );
      case "dingtalk":
        return (
          <DingTalkDrawer
            view={dingtalk}
            busy={dingtalkBusy}
            problem={dingtalkProblem}
            onRun={onDingTalkRun}
            onClose={onClose}
          />
        );
      case "obsidian":
        return <ObsidianDrawer onClose={onClose} />;
      case "westock":
        return <WestockDrawer onClose={onClose} />;
      case "danjuan":
        return <DanjuanDrawer onConnect={onOpenDanjuanModal} onClose={onClose} />;
      case "feeds":
        return <FeedsDrawer onClose={onClose} />;
      case "composio":
        return (
          <ComposioDrawer
            slug={target.slug}
            name={target.name}
            logo={target.logo}
            onManageKey={onManageComposioKey}
            onClose={onClose}
          />
        );
      case "plugin": {
        const plugin = plugins?.find((p) => p.id === target.id);
        return plugin !== undefined ? (
          <PluginDrawer plugin={plugin} onRemoved={onClose} onClose={onClose} />
        ) : null;
      }
    }
  };

  return (
    <div className="app-no-drag absolute inset-0 z-30 flex justify-end">
      <button
        type="button"
        aria-label="关闭抽屉"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 bg-overlay"
      />
      <aside
        role="dialog"
        aria-modal="true"
        className="relative z-10 flex h-full w-[min(460px,92%)] flex-col overflow-hidden border-line-strong border-l bg-canvas shadow-(--ah-shadow-dialog)"
      >
        {renderBody() ?? (
          <div className="flex flex-1 items-center justify-center p-6 text-ink-muted text-sm">
            正在加载详情…
          </div>
        )}
      </aside>
    </div>
  );
}
