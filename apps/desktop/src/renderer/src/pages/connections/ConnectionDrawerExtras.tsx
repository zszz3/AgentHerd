// Drawer inspector bodies for market/research sources, public feeds, Composio cloud apps
// (including 1-step key onboarding -> OAuth connect), and installed MCP plugins.

import type {
  DanjuanTest,
  DanjuanView,
  FeedSource,
  PluginView,
  WestockTest,
} from "@agentherd/host/api";
import {
  Activity,
  Download,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Badge, Button, Field, inputClass, Switch } from "../../components/ui";
import {
  cloudAppDescription,
  DANJUAN_ABILITIES,
  FEED_ABOUT,
  FEED_EXAMPLES,
  NOTION_ABILITIES,
  WESTOCK_ABILITIES,
} from "../../connections";
import { pluginBadge } from "../../plugins";
import { call, useApp } from "../../store";
import { ActionsCard } from "./ConnectionActions";
import {
  badgeTone,
  CapabilitiesCard,
  ConnectionTile,
  CopyablePrompt,
  DrawerShell,
} from "./ConnectionPieces";

const COMPOSIO_KEYS_URL = "https://platform.composio.dev/";

export function WestockDrawer({ onClose }: { onClose: () => void }) {
  const westock = useApp((s) => s.westock);
  const [busy, setBusy] = useState<"toggle" | "install" | "remove" | "test" | "check">();
  const [testResult, setTestResult] = useState<WestockTest>();

  const toggleEnabled = async (on: boolean) => {
    setBusy("toggle");
    const next = await call((h) => h.setWestockEnabled(on));
    if (next !== undefined) useApp.setState({ westock: next });
    setBusy(undefined);
  };
  const installCli = async () => {
    setBusy("install");
    const next = await call((h) => h.installWestock());
    if (next !== undefined) useApp.setState({ westock: next });
    setBusy(undefined);
  };
  const removeCli = async () => {
    setBusy("remove");
    const next = await call((h) => h.removeWestock());
    if (next !== undefined) useApp.setState({ westock: next });
    setBusy(undefined);
  };
  const refreshCli = async () => {
    setBusy("check");
    const next = await call((h) => h.westock());
    if (next !== undefined) useApp.setState({ westock: next });
    setBusy(undefined);
  };
  const runTest = async () => {
    setBusy("test");
    setTestResult(undefined);
    const res = await call((h) => h.testWestock());
    if (res !== undefined) {
      useApp.setState({ westock: res.westock });
      setTestResult(res);
    }
    setBusy(undefined);
  };

  const installing = westock?.cliState === "installing" || busy === "install";
  const cliReady = westock?.cliState === "ready";
  const badge =
    westock === undefined ? (
      <Badge>检查中…</Badge>
    ) : !westock.enabled ? (
      <Badge>已关闭</Badge>
    ) : westock.cliState === "installing" ? (
      <Badge tone="blue">正在安装 CLI</Badge>
    ) : cliReady ? (
      <Badge tone="green">实时行情 · CLI {westock.version ?? "0.0.2"}</Badge>
    ) : westock.cliState === "failed" ? (
      <Badge tone="amber">实时行情已开 · CLI 异常</Badge>
    ) : (
      <Badge tone="green">实时行情已开</Badge>
    );

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile tile="股" tone={westock?.enabled ? "green" : "gray"} size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">腾讯自选股</h2>
              {badge}
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">免登录实时行情 + 可选深度投研 CLI</p>
          </div>
        </div>
      }
      body={
        <>
          {westock?.problem !== undefined && (
            <div className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs leading-relaxed">
              {westock.problem}
            </div>
          )}
          {testResult !== undefined && (
            <div className="space-y-2 rounded-card border border-line bg-surface p-3.5">
              <div
                className={`font-medium text-xs ${testResult.ok ? "text-success-text" : "text-danger-text"}`}
              >
                {testResult.message}
              </div>
              {testResult.sample !== undefined && (
                <pre className="selectable m-0 overflow-x-auto whitespace-pre-wrap rounded-lg border border-line bg-inset px-3 py-2 font-mono text-[11.5px] text-ink-2 leading-relaxed">
                  {testResult.sample}
                </pre>
              )}
            </div>
          )}
          {westock?.enabled ? (
            <ActionsCard
              connection={{ kind: "westock" }}
              example={WESTOCK_ABILITIES.example}
              refresh={cliReady ? "cli" : ""}
            />
          ) : (
            <CapabilitiesCard spec={WESTOCK_ABILITIES} />
          )}
          <div className="space-y-2.5 rounded-card border border-line bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-ink-2 text-xs">深度投研 CLI（westock）</span>
              {cliReady ? (
                <Badge tone="green">v{westock.version ?? "0.0.2"}</Badge>
              ) : (
                <Badge>未安装</Badge>
              )}
            </div>
            <p className="text-ink-2 text-xs leading-relaxed">
              实时报价已内置免安装；需要历史 K 线、技术指标、财报与资金流向时，可一键安装官方
              @tencent-adm/westock-data CLI。
            </p>
            {cliReady && westock.path !== undefined && (
              <div
                className="selectable truncate font-mono text-[11px] text-ink-muted"
                title={westock.path}
              >
                {westock.managed ? "AgentHerd 托管" : "系统 PATH"} · {westock.path}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {installing ? (
                <Button size="sm" variant="primary" disabled>
                  <Loader2 size={12} className="animate-spin" />
                  正在安装官方 CLI…
                </Button>
              ) : cliReady ? (
                <>
                  <Button size="sm" disabled={busy !== undefined} onClick={() => void refreshCli()}>
                    {busy === "check" ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <RefreshCw size={12} />
                    )}
                    重新检测
                  </Button>
                  {westock.managed === true && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== undefined}
                      onClick={() => void removeCli()}
                    >
                      {busy === "remove" ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Trash2 size={12} />
                      )}
                      移除 CLI
                    </Button>
                  )}
                </>
              ) : westock?.supported ? (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy !== undefined}
                  onClick={() => void installCli()}
                >
                  <Download size={12} />
                  {westock.cliState === "failed" ? "重试安装 CLI" : "安装 westock CLI"}
                </Button>
              ) : (
                <span className="text-ink-muted text-xs">当前系统暂不支持一键安装官方 CLI</span>
              )}
            </div>
          </div>
        </>
      }
      footer={
        <>
          <Button size="sm" disabled={busy !== undefined} onClick={() => void runTest()}>
            {busy === "test" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Activity size={12} />
            )}
            连接测试
          </Button>
          <div className="flex items-center gap-2 text-ink-muted text-xs">
            <span>启用行情</span>
            <Switch
              label="启用腾讯自选股"
              checked={westock?.enabled ?? true}
              disabled={westock === undefined || busy !== undefined}
              onChange={(on) => void toggleEnabled(on)}
            />
          </div>
        </>
      }
    />
  );
}

export function DanjuanDrawer({
  onConnect,
  onClose,
}: {
  onConnect: (danjuan: DanjuanView) => void;
  onClose: () => void;
}) {
  const danjuan = useApp((s) => s.danjuan);
  const [busy, setBusy] = useState<"test" | "logout">();
  const [testResult, setTestResult] = useState<DanjuanTest>();

  const ready = danjuan?.state === "ready";
  const expired = danjuan?.state === "signed-out" || danjuan?.state === "failed";

  const runTest = async () => {
    setBusy("test");
    setTestResult(undefined);
    const res = await call((h) => h.testDanjuan());
    if (res !== undefined) {
      useApp.setState({ danjuan: res.danjuan });
      setTestResult(res);
    }
    setBusy(undefined);
  };
  const logout = async () => {
    setBusy("logout");
    setTestResult(undefined);
    const next = await call((h) => h.logoutDanjuan());
    if (next !== undefined) useApp.setState({ danjuan: next });
    setBusy(undefined);
  };

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile tile="基" tone={ready ? "green" : expired ? "amber" : "gray"} size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">雪球基金</h2>
              {danjuan === undefined ? (
                <Badge>检查中…</Badge>
              ) : !danjuan.available ? (
                <Badge>需 Chrome / Edge</Badge>
              ) : ready ? (
                <Badge tone="green">
                  已连接{danjuan.account !== undefined ? ` · ${danjuan.account}` : ""}
                </Badge>
              ) : danjuan.state === "signed-out" ? (
                <Badge tone="amber">登录失效</Badge>
              ) : danjuan.state === "failed" ? (
                <Badge tone="red">出错</Badge>
              ) : (
                <Badge>未连接</Badge>
              )}
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">独立浏览器窗口登录 · 仅只读查询持仓</p>
          </div>
        </div>
      }
      body={
        <>
          {danjuan?.state === "failed" && danjuan.problem !== undefined && (
            <div className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs">
              {danjuan.problem}
            </div>
          )}
          {danjuan?.state === "signed-out" && (
            <div className="rounded-lg bg-warning-soft px-3 py-2 text-warning-text text-xs">
              登录态已失效，重新登录后即可恢复基金持仓查询。
            </div>
          )}
          {testResult !== undefined && (
            <div className="space-y-2 rounded-card border border-line bg-surface p-3.5">
              <div
                className={`font-medium text-xs ${testResult.ok ? "text-success-text" : "text-danger-text"}`}
              >
                {testResult.message}
              </div>
              {testResult.sample !== undefined && (
                <pre className="selectable m-0 overflow-x-auto whitespace-pre-wrap rounded-lg border border-line bg-inset px-3 py-2 font-mono text-[11.5px] text-ink-2 leading-relaxed">
                  {testResult.sample}
                </pre>
              )}
            </div>
          )}
          {ready ? (
            <ActionsCard connection={{ kind: "danjuan" }} example={DANJUAN_ABILITIES.example} />
          ) : (
            <CapabilitiesCard spec={DANJUAN_ABILITIES} />
          )}
          <p className="text-ink-muted text-xs leading-relaxed">
            通过本机独立浏览器访问 danjuanfunds.com，登录态仅存在本机，绝不触碰申购、赎回或转账。
          </p>
        </>
      }
      footer={
        danjuan === undefined || !danjuan.available ? (
          <span className="text-ink-muted text-xs">需要本机安装 Chrome 或 Edge</span>
        ) : ready ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== undefined}
              onClick={() => void logout()}
            >
              <LogOut size={12} />
              退出登录
            </Button>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={busy !== undefined} onClick={() => void runTest()}>
                {busy === "test" ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Activity size={12} />
                )}
                测试连接
              </Button>
              <Button size="sm" onClick={() => onConnect(danjuan)}>
                <RefreshCw size={12} />
                重新登录
              </Button>
            </div>
          </>
        ) : (
          <>
            {danjuan.enabled ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy !== undefined}
                onClick={() => void logout()}
              >
                退出登录
              </Button>
            ) : (
              <span />
            )}
            <Button variant="primary" size="sm" onClick={() => onConnect(danjuan)}>
              <Link2 size={12} />
              {danjuan.state === "signed-out" ? "重新登录" : "打开登录窗口"}
            </Button>
          </>
        )
      }
    />
  );
}

export function FeedsDrawer({ onClose }: { onClose: () => void }) {
  const feeds = useApp((s) => s.feeds);
  const [busySource, setBusySource] = useState<FeedSource>();

  const toggle = async (source: FeedSource, on: boolean) => {
    setBusySource(source);
    const next = await call((h) => h.setFeed(source, on));
    if (next !== undefined) useApp.setState({ feeds: next });
    setBusySource(undefined);
  };

  const onCount = (feeds ?? []).filter((f) => f.on).length;
  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile tile="讯" tone={onCount > 0 ? "green" : "gray"} size="lg" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">公开资讯</h2>
              {feeds !== undefined && (
                <Badge tone={onCount > 0 ? "green" : "gray"}>
                  {onCount} / {feeds.length} 已开
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">免登录数据源，可在信箱里加定时推送</p>
          </div>
        </div>
      }
      body={
        <>
          <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
            {feeds === undefined ? (
              <div className="flex items-center gap-2 px-4 py-4 text-ink-muted text-xs">
                <Loader2 size={13} className="animate-spin" />
                正在加载…
              </div>
            ) : (
              feeds.map((f) => (
                <div key={f.source} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <div className="font-medium text-ink text-sm">{f.name}</div>
                    <div className="mt-0.5 text-ink-muted text-xs">{FEED_ABOUT[f.source]}</div>
                  </div>
                  <Switch
                    label={f.name}
                    checked={f.on}
                    disabled={busySource === f.source}
                    onChange={(on) => void toggle(f.source, on)}
                  />
                </div>
              ))
            )}
          </div>
          {onCount > 0 && (
            <ActionsCard
              connection={{ kind: "feeds" }}
              refresh={(feeds ?? [])
                .filter((f) => f.on)
                .map((f) => f.source)
                .join(",")}
            />
          )}
          <div className="space-y-2 rounded-card border border-line bg-surface p-4">
            <div className="font-semibold text-ink-2 text-xs">搭配信箱定时推送</div>
            {(feeds ?? []).map((f) => (
              <CopyablePrompt key={f.source} text={FEED_EXAMPLES[f.source]} label="复制" />
            ))}
          </div>
        </>
      }
      footer={
        <>
          <span />
          <Button size="sm" onClick={onClose}>
            完成
          </Button>
        </>
      }
    />
  );
}

export function ComposioDrawer({
  slug,
  name,
  logo,
  onManageKey,
  onClose,
}: {
  slug: string;
  name: string;
  logo?: string;
  onManageKey: () => void;
  onClose: () => void;
}) {
  const apps = useApp((s) => s.apps);
  const [keyInput, setKeyInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const hasKey = apps?.hasKey === true;
  const live = apps?.apps.find((a) => a.slug === slug);
  const connected = live?.connected === true;
  const connecting = live?.connecting === true;
  const displayName = live?.name ?? name;
  const displayLogo = live?.logo ?? logo;

  const connect = async () => {
    setBusy(true);
    setProblem(undefined);
    const link = await call((h) => h.connectApp(slug));
    setBusy(false);
    if (link !== undefined) window.open(link.url, "_blank");
  };

  const saveKeyAndConnect = async () => {
    const trimmed = keyInput.trim();
    if (trimmed === "") return;
    setBusy(true);
    setProblem(undefined);
    const view = await call((h) => h.setComposioKey(trimmed));
    if (view === undefined) {
      setBusy(false);
      return;
    }
    useApp.setState({ apps: view });
    if (view.problem !== undefined) {
      setProblem(view.problem);
      setBusy(false);
      return;
    }
    setKeyInput("");
    const link = await call((h) => h.connectApp(slug));
    setBusy(false);
    if (link !== undefined) window.open(link.url, "_blank");
  };

  const disconnect = async () => {
    setBusy(true);
    const view = await call((h) => h.disconnectApp(slug));
    setBusy(false);
    if (view !== undefined) useApp.setState({ apps: view });
  };

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile
            tile={displayName.slice(0, 1).toUpperCase()}
            logo={displayLogo}
            tone={connected ? "green" : "blue"}
            size="lg"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">{displayName}</h2>
              {connected ? (
                <Badge tone="green">已连接</Badge>
              ) : connecting ? (
                <Badge tone="blue">等待登录</Badge>
              ) : (
                <Badge tone="blue">Composio</Badge>
              )}
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">云端 OAuth 连接 · {slug}</p>
          </div>
        </div>
      }
      body={
        <>
          {!hasKey && (
            <div className="space-y-2.5 rounded-card border border-line bg-surface p-4">
              <div className="font-semibold text-ink-2 text-xs">
                首次连接云端应用：填一次 Composio API Key
              </div>
              <p className="text-ink-muted text-xs leading-relaxed">
                在{" "}
                <a
                  href={COMPOSIO_KEYS_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="text-accent-text hover:underline"
                >
                  platform.composio.dev
                </a>{" "}
                免费注册，到 Settings → API Keys 复制 Key 填在下方；填这一次之后，连接
                Notion、Gmail、 GitHub 等 100+ 云端应用都只需一键 OAuth。
              </p>
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveKeyAndConnect();
                }}
              >
                <input
                  className={`${inputClass} min-w-0 flex-1 font-mono`}
                  type="password"
                  autoComplete="new-password"
                  name="composio-drawer-key"
                  spellCheck={false}
                  value={keyInput}
                  onChange={(e) => setKeyInput(e.target.value)}
                  placeholder="粘贴 Composio API Key"
                  disabled={busy}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={busy || keyInput.trim() === ""}
                >
                  {busy ? "检查中…" : "保存并连接"}
                </Button>
              </form>
              {problem !== undefined && <p className="text-danger-text text-xs">{problem}</p>}
            </div>
          )}

          {connecting && (
            <div className="rounded-lg bg-accent-soft px-3 py-2 text-accent-text text-xs">
              已在浏览器打开授权页，完成登录后这里会自动更新为「已连接」。
            </div>
          )}

          {connected ? (
            <ActionsCard
              connection={{ kind: "composio", slug }}
              example={slug === "notion" ? NOTION_ABILITIES.example : undefined}
            />
          ) : slug === "notion" ? (
            <CapabilitiesCard spec={NOTION_ABILITIES} />
          ) : (
            <div className="space-y-1.5 rounded-card border border-line bg-surface p-4">
              <div className="font-semibold text-ink-2 text-xs">能力说明</div>
              <p className="text-ink-2 text-xs leading-relaxed">
                {cloudAppDescription(slug)}
                。涉及新建、修改或对外发送内容的操作，默认先问你，连上后可以逐项改。
              </p>
            </div>
          )}
        </>
      }
      footer={
        connected ? (
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>
              <LogOut size={12} />
              断开 {displayName}
            </Button>
            <Button variant="ghost" size="sm" onClick={onManageKey}>
              <KeyRound size={12} />
              管理 Composio Key
            </Button>
          </>
        ) : hasKey ? (
          <>
            <Button variant="ghost" size="sm" onClick={onManageKey}>
              <KeyRound size={12} />
              更换 Key
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || connecting}
              onClick={() => void connect()}
            >
              <Link2 size={12} />
              {connecting ? "等待浏览器登录…" : `连接 ${displayName}`}
            </Button>
          </>
        ) : (
          <>
            <span />
            <span className="text-ink-muted text-xs">保存 Key 后会自动打开授权页</span>
          </>
        )
      }
    />
  );
}

export function PluginDrawer({
  plugin,
  onRemoved,
  onClose,
}: {
  plugin: PluginView;
  onRemoved: () => void;
  onClose: () => void;
}) {
  const badge = pluginBadge(plugin);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const patch = async (p: {
    enabled?: boolean;
    herder?: boolean;
    keys?: Record<string, string>;
  }) => {
    setBusy(true);
    const list = await call((h) => h.setPlugin(plugin.id, p));
    if (list !== undefined) useApp.setState({ plugins: list });
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    const list = await call((h) => h.removePlugin(plugin.id));
    setBusy(false);
    if (list !== undefined) {
      useApp.setState({ plugins: list });
      useApp.getState().toast(`已删除插件 ${plugin.name}`, "info");
      onRemoved();
    }
  };

  const missingKeys = plugin.keys.filter((k) => !plugin.keysSet.includes(k));

  return (
    <DrawerShell
      onClose={onClose}
      header={
        <div className="flex items-start gap-3">
          <ConnectionTile
            tile="插"
            tone={badge.tone === "green" ? "purple" : badge.tone}
            size="lg"
            isPlugin
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] text-ink">{plugin.name}</h2>
              <Badge tone={badgeTone(badge.tone)}>{badge.label}</Badge>
            </div>
            <p className="mt-0.5 text-ink-muted text-xs">
              {plugin.format === "gemini" ? "Gemini CLI 扩展" : "Claude Code 插件"}
              {plugin.author !== undefined ? ` · ${plugin.author}` : ""}
            </p>
          </div>
        </div>
      }
      body={
        <>
          {plugin.problem !== undefined && plugin.enabled && (
            <div className="rounded-lg bg-danger-soft px-3 py-2 text-danger-text text-xs">
              {plugin.problem}
            </div>
          )}
          {missingKeys.length > 0 && plugin.enabled && (
            <div className="rounded-lg bg-warning-soft px-3 py-2 text-warning-text text-xs">
              缺少必填 Key：{missingKeys.join("、")}，填完保存后即可生效。
            </div>
          )}
          {plugin.description !== "" && (
            <p className="text-ink-2 text-xs leading-relaxed">{plugin.description}</p>
          )}

          {plugin.keys.length > 0 && (
            <div className="space-y-3 rounded-card border border-line bg-surface p-4">
              <div className="font-semibold text-ink-2 text-xs">所需 API Key</div>
              {plugin.keys.map((k) => (
                <Field
                  key={k}
                  label={k}
                  hint={plugin.keysSet.includes(k) ? "已保存；填新的会替换" : "还没填"}
                >
                  <input
                    className={`${inputClass} font-mono`}
                    type="password"
                    value={keys[k] ?? ""}
                    placeholder={plugin.keysSet.includes(k) ? "••••••" : "粘贴 Key"}
                    onChange={(e) => setKeys({ ...keys, [k]: e.target.value })}
                  />
                </Field>
              ))}
              <Button
                variant="primary"
                size="sm"
                disabled={busy || Object.values(keys).every((v) => v.trim() === "")}
                onClick={() =>
                  void patch({ keys }).then(() => {
                    setKeys({});
                    useApp.getState().toast("已保存插件 Key", "info");
                  })
                }
              >
                保存 Key
              </Button>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 rounded-card border border-line bg-surface p-4">
            <div className="min-w-0">
              <div className="font-medium text-ink text-sm">主管也能用</div>
              <div className="mt-0.5 text-ink-muted text-xs leading-relaxed">
                开启后，主管回答问题时也可使用它的只读工具和技能；默认关闭，仅任务里的 Agent 可用。
              </div>
            </div>
            <Switch
              label="主管也能用"
              checked={plugin.herder}
              disabled={busy || !plugin.enabled}
              onChange={(herder) => void patch({ herder })}
            />
          </div>

          {plugin.enabled && (
            <ActionsCard
              connection={{ kind: "plugin", id: plugin.id }}
              refresh={`${plugin.keysSet.join(",")}|${plugin.problem ?? ""}`}
            />
          )}

          <div className="space-y-2 rounded-card border border-line bg-surface p-4 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-ink-2">工具服务与技能</span>
              {plugin.link !== "" && (
                <a
                  href={plugin.link}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-accent-text hover:underline"
                >
                  源码
                  <ExternalLink size={11} />
                </a>
              )}
            </div>
            {plugin.servers.map((s) => (
              <div key={s.name} className="space-y-1">
                <div className="text-ink-muted">{s.kind === "stdio" ? "本机运行" : "联网服务"}</div>
                <code className="selectable block break-all rounded-md bg-inset px-2.5 py-1.5 font-mono text-[11px] text-ink-2">
                  {s.run}
                </code>
              </div>
            ))}
            {plugin.skills.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span className="text-ink-muted">技能</span>
                {plugin.skills.map((sk) => (
                  <Badge key={sk.name} tone="blue">
                    {sk.name}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </>
      }
      footer={
        confirmRemove ? (
          <>
            <span className="text-ink-2 text-xs">删除插件文件和 Key？</span>
            <div className="flex items-center gap-1.5">
              <Button variant="danger" size="sm" disabled={busy} onClick={() => void remove()}>
                确认删除
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(false)}>
                取消
              </Button>
            </div>
          </>
        ) : (
          <>
            <Button variant="danger" size="sm" onClick={() => setConfirmRemove(true)}>
              删除插件
            </Button>
            <div className="flex items-center gap-2 text-ink-muted text-xs">
              <span>启用插件</span>
              <Switch
                label={`${plugin.enabled ? "关掉" : "打开"} ${plugin.name}`}
                checked={plugin.enabled}
                disabled={busy}
                onChange={(enabled) => void patch({ enabled })}
              />
            </div>
          </>
        )
      }
    />
  );
}
