// 应用连接: full-card 2-mode workspace modeled after Claude Connectors / ChatGPT Apps / Raycast:
// - 我的连接: quiet, unified list of active and attention-needed connections with quick actions.
// - 发现与扩展: searchable unified directory of built-ins, Composio cloud apps, and official plugins.
// Clicking any connection opens a slide-over inspector drawer on the right.

import type {
  AppView,
  DingTalkView,
  PluginCatalogEntry,
  PluginPreview,
  RemoteHost,
  SocialView,
  WecomView,
} from "@agentherd/host/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyDingTalkView } from "../components/DingTalkSection";
import {
  buildDirectoryEntries,
  buildMyConnections,
  type ConnectionsMode,
  type ConnectionsSnapshot,
  type DirectoryEntry,
  type DiscoverFilter,
  type DrawerTarget,
  filterDirectoryEntries,
  LARK_SIGN_OUT_CONFIRM,
  type LarkArea,
  type MyConnectionItem,
} from "../connections";
import { call, host, useApp } from "../store";
import { ConnectionDrawer } from "./connections/ConnectionDrawer";
import {
  ComposioKeyModal,
  DanjuanConnectModal,
  LarkConnectModal,
  PluginConsentModal,
  PluginLinkModal,
  SocialConnectModal,
} from "./connections/ConnectionModals";
import { ConnectionsTopBar } from "./connections/ConnectionsTopBar";
import { DiscoverDirectoryView } from "./connections/DiscoverDirectoryView";
import { MyConnectionsView } from "./connections/MyConnectionsView";

type ActiveModal =
  | { kind: "social"; platform: SocialView["platform"] }
  | { kind: "lark"; grant?: LarkArea[] }
  | { kind: "danjuan" }
  | { kind: "composio-key" }
  | { kind: "plugin-link" }
  | { kind: "plugin-consent"; preview: PluginPreview };

export function ConnectionsPage() {
  const socials = useApp((s) => s.socials);
  const lark = useApp((s) => s.lark);
  const apps = useApp((s) => s.apps);
  const feeds = useApp((s) => s.feeds);
  const westock = useApp((s) => s.westock);
  const danjuan = useApp((s) => s.danjuan);
  const plugins = useApp((s) => s.plugins);
  const obsidianVault = useApp((s) => s.status?.obsidianVault) ?? "";

  const [mode, setMode] = useState<ConnectionsMode>("mine");
  const [dirFilter, setDirFilter] = useState<DiscoverFilter>("all");
  const [dirQuery, setDirQuery] = useState("");
  const [pluginCategory, setPluginCategory] = useState<string | undefined>();
  const [drawer, setDrawer] = useState<DrawerTarget | undefined>();
  const [modal, setModal] = useState<ActiveModal | undefined>();
  const [busyKey, setBusyKey] = useState<string | undefined>();

  // Plugin catalog & remote Composio search results for 发现与扩展.
  const [catalog, setCatalog] = useState<PluginCatalogEntry[] | undefined>();
  const [catalogLoading, setCatalogLoading] = useState(false);
  const catalogRequested = useRef(false);
  const [lookingSource, setLookingSource] = useState<string | undefined>();
  const [remoteComposio, setRemoteComposio] = useState<
    { query: string; apps: AppView[] } | undefined
  >();

  // WeCom state & polling (kept in sync with host().wecom()).
  const [wecom, setWecom] = useState<WecomView | undefined>();
  const [wecomBusy, setWecomBusy] = useState(false);
  const [wecomError, setWecomError] = useState("");
  const wecomRev = useRef(0);

  // DingTalk state & polling (kept in sync with host().dingtalk()).
  const [dingtalk, setDingtalk] = useState<DingTalkView | undefined>();
  const [dingtalkBusy, setDingtalkBusy] = useState(false);
  const [dingtalkProblem, setDingtalkProblem] = useState("");
  const dingtalkRev = useRef(0);

  // Load all connection snapshots on mount.
  useEffect(() => {
    void call((h) => h.socials()).then((v) => v && useApp.setState({ socials: v }));
    void call((h) => h.lark()).then((v) => v && useApp.setState({ lark: v }));
    void call((h) => h.apps()).then((v) => v && useApp.setState({ apps: v }));
    void call((h) => h.feeds()).then((v) => v && useApp.setState({ feeds: v }));
    void call((h) => h.westock()).then((v) => v && useApp.setState({ westock: v }));
    void call((h) => h.danjuan()).then((v) => v && useApp.setState({ danjuan: v }));
    void call((h) => h.plugins()).then((v) => v && useApp.setState({ plugins: v }));
  }, []);

  // Load WeCom status on mount and poll while QR login is in progress.
  useEffect(() => {
    let active = true;
    void host()
      .wecom()
      .then((next) => {
        if (active) setWecom(next);
      })
      .catch(() => {
        if (active) setWecomError("无法读取企业微信连接，请重试。");
      });
    return () => {
      active = false;
      wecomRev.current++;
    };
  }, []);

  useEffect(() => {
    if (wecom?.state !== "connecting" || wecomBusy) return;
    let active = true;
    const started = wecomRev.current;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await host().wecom();
        if (!active || started !== wecomRev.current) return;
        setWecom(next);
        if (next.state === "connecting") timer = setTimeout(poll, 1000);
      } catch {
        if (active && started === wecomRev.current) {
          setWecomError("无法读取登录状态，请重新检查或取消登录。");
        }
      }
    };
    timer = setTimeout(poll, 1000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [wecom?.state, wecomBusy]);

  // Load DingTalk status and poll while connecting / connected.
  useEffect(
    () => () => {
      dingtalkRev.current++;
    },
    [],
  );

  useEffect(() => {
    const dtState = dingtalk?.state;
    const connecting = dtState === "connecting";
    const connected = dtState === "connected";
    if (
      (dtState !== undefined && !connecting && !connected) ||
      dingtalkBusy ||
      dingtalkProblem !== ""
    ) {
      return;
    }
    const started = dingtalkRev.current;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const next = applyDingTalkView(dingtalkRev.current, started, await host().dingtalk());
        if (!active || next === undefined) return;
        setDingtalk(next);
        if (next.state === "connecting") timer = setTimeout(read, 1000);
        if (next.state === "connected") timer = setTimeout(read, 30_000);
      } catch {
        if (active && started === dingtalkRev.current) {
          setDingtalkProblem("无法读取钉钉连接状态，请重新检查。");
        }
      }
    };
    if (connecting) timer = setTimeout(read, 1000);
    else void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [dingtalk?.state, dingtalkBusy, dingtalkProblem]);

  // Fetch the official plugin catalog once when entering 发现与扩展.
  useEffect(() => {
    if (mode !== "discover" || catalogRequested.current) return;
    catalogRequested.current = true;
    setCatalogLoading(true);
    void call((h) => h.pluginCatalog()).then((list) => {
      setCatalog(list ?? []);
      setCatalogLoading(false);
    });
  }, [mode]);

  // Remote Composio search when the owner has a key and types a query in 发现与扩展.
  useEffect(() => {
    const q = dirQuery.trim();
    if (mode !== "discover" || apps?.hasKey !== true || q === "") return;
    let active = true;
    const timer = setTimeout(async () => {
      const view = await call((h) => h.apps(q));
      if (!active || view === undefined) return;
      setRemoteComposio({ query: q.toLowerCase(), apps: view.apps });
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [mode, apps?.hasKey, dirQuery]);

  const runWecom = useCallback(
    async (request: (h: RemoteHost) => Promise<WecomView>, failMessage: string) => {
      const started = ++wecomRev.current;
      setWecomBusy(true);
      setWecomError("");
      try {
        const next = await request(host());
        if (started !== wecomRev.current) return;
        setWecom(next);
      } catch {
        if (started === wecomRev.current) setWecomError(failMessage);
      } finally {
        if (started === wecomRev.current) setWecomBusy(false);
      }
    },
    [],
  );

  const runDingTalk = useCallback(async (request: (h: RemoteHost) => Promise<DingTalkView>) => {
    const started = ++dingtalkRev.current;
    setDingtalkBusy(true);
    setDingtalkProblem("");
    try {
      const next = applyDingTalkView(dingtalkRev.current, started, await request(host()));
      if (next !== undefined) setDingtalk(next);
    } catch {
      if (started === dingtalkRev.current)
        setDingtalkProblem("无法更新钉钉连接，请重试或检查状态。");
    } finally {
      if (started === dingtalkRev.current) setDingtalkBusy(false);
    }
  }, []);

  const previewPlugin = useCallback(async (source: string) => {
    setLookingSource(source);
    const preview = await call((h) => h.previewPlugin(source));
    setLookingSource(undefined);
    if (preview !== undefined) {
      setModal({ kind: "plugin-consent", preview });
    }
  }, []);

  const snapshot: ConnectionsSnapshot = useMemo(
    () => ({
      socials,
      lark,
      wecom,
      dingtalk,
      obsidianVault,
      apps,
      westock,
      danjuan,
      feeds,
      plugins,
    }),
    [socials, lark, wecom, dingtalk, obsidianVault, apps, westock, danjuan, feeds, plugins],
  );

  const myConnections = useMemo(() => buildMyConnections(snapshot), [snapshot]);

  const activeRemoteComposio =
    remoteComposio !== undefined && remoteComposio.query === dirQuery.trim().toLowerCase()
      ? remoteComposio.apps
      : undefined;

  const directoryEntries = useMemo(
    () => buildDirectoryEntries(snapshot, catalog ?? [], activeRemoteComposio),
    [snapshot, catalog, activeRemoteComposio],
  );

  const filteredDirectory = useMemo(
    () => filterDirectoryEntries(directoryEntries, dirFilter, dirQuery, pluginCategory),
    [directoryEntries, dirFilter, dirQuery, pluginCategory],
  );

  const handleQuickAction = useCallback(async (item: MyConnectionItem, nextChecked?: boolean) => {
    setBusyKey(item.key);
    try {
      switch (item.quickAction) {
        case "reconnect-social":
          if (item.target.kind === "social") {
            setModal({ kind: "social", platform: item.target.platform });
          }
          break;
        case "reconnect-lark":
          setModal({ kind: "lark" });
          break;
        case "reconnect-danjuan":
          setModal({ kind: "danjuan" });
          break;
        case "test-social":
          if (item.target.kind === "social") {
            const platform = item.target.platform;
            const res = await call((h) => h.testSocial(platform));
            if (res !== undefined) {
              useApp.setState({ socials: res.socials });
              useApp.getState().toast(res.message, res.ok ? "info" : "error");
            }
          }
          break;
        case "test-lark": {
          const res = await call((h) => h.testLark());
          if (res !== undefined) {
            useApp.setState({ lark: res.lark });
            useApp.getState().toast(res.message, res.ok ? "info" : "error");
          }
          break;
        }
        case "test-danjuan": {
          const res = await call((h) => h.testDanjuan());
          if (res !== undefined) {
            useApp.setState({ danjuan: res.danjuan });
            useApp.getState().toast(res.message, res.ok ? "info" : "error");
          }
          break;
        }
        case "toggle-westock": {
          const next = await call((h) => h.setWestockEnabled(nextChecked === true));
          if (next !== undefined) useApp.setState({ westock: next });
          break;
        }
        case "toggle-plugin":
          if (item.target.kind === "plugin") {
            const id = item.target.id;
            const next = await call((h) => h.setPlugin(id, { enabled: nextChecked === true }));
            if (next !== undefined) useApp.setState({ plugins: next });
          }
          break;
        case "toggle-feeds": {
          const on = nextChecked === true;
          for (const feed of useApp.getState().feeds ?? []) {
            if (feed.on === on) continue;
            const next = await call((h) => h.setFeed(feed.source, on));
            if (next === undefined) break;
            useApp.setState({ feeds: next });
          }
          break;
        }
        default:
          setDrawer(item.target);
      }
    } finally {
      setBusyKey(undefined);
    }
  }, []);

  // Same steps as 断开 / 退出登录 / 清除路径 in the drawers: the connection is turned off and
  // leaves 我的连接. A working connection asks first, since getting it back needs a new sign-in.
  const handleDisconnect = useCallback(
    async (item: MyConnectionItem) => {
      // 飞书 is the machine's own lark-cli: say that signing out reaches past AgentHerd.
      const question =
        item.target.kind === "lark"
          ? LARK_SIGN_OUT_CONFIRM
          : `断开${item.name}？之后要重新连接才能再用。`;
      if (!item.attention && !window.confirm(question)) return;
      setBusyKey(item.key);
      try {
        switch (item.target.kind) {
          case "social": {
            const platform = item.target.platform;
            await call((h) => h.socialLogout(platform));
            const next = await call((h) => h.disableSocial(platform));
            if (next === undefined) return;
            useApp.setState({ socials: next });
            break;
          }
          case "lark": {
            const next = await call((h) => h.logoutLark());
            if (next === undefined) return;
            useApp.setState({ lark: next });
            break;
          }
          case "danjuan": {
            const next = await call((h) => h.logoutDanjuan());
            if (next === undefined) return;
            useApp.setState({ danjuan: next });
            break;
          }
          case "wecom":
            // runWecom and runDingTalk show their own errors; a failed reset stays listed.
            await runWecom((h) => h.disconnectWecom(), "无法断开企业微信连接，请重试。");
            return;
          case "dingtalk":
            await runDingTalk((h) => h.disconnectDingTalk());
            return;
          case "obsidian": {
            const status = await call((h) => h.updateSettings({ obsidianVault: "" }));
            if (status === undefined) return;
            useApp.setState({ status });
            break;
          }
          case "composio": {
            const slug = item.target.slug;
            const next = await call((h) => h.disconnectApp(slug));
            if (next === undefined) return;
            useApp.setState({ apps: next });
            break;
          }
          default:
            return;
        }
        useApp.getState().toast(`已断开${item.name}`, "info");
      } finally {
        setBusyKey(undefined);
      }
    },
    [runWecom, runDingTalk],
  );

  const handleDirectoryConnect = useCallback(
    (entry: DirectoryEntry) => {
      if (entry.target.kind === "catalog-plugin") {
        if (entry.pluginSource !== undefined) void previewPlugin(entry.pluginSource);
        return;
      }
      switch (entry.target.kind) {
        case "social":
          setModal({ kind: "social", platform: entry.target.platform });
          return;
        case "lark":
          setModal({ kind: "lark" });
          return;
        case "danjuan":
          setModal({ kind: "danjuan" });
          return;
        case "wecom":
          setDrawer({ kind: "wecom" });
          if (wecom?.state === "disconnected" || wecom?.state === "failed") {
            void runWecom((h) => h.startWecomLogin(), "无法发起企业微信登录，请重试。");
          }
          return;
        case "westock":
          void call((h) => h.setWestockEnabled(true)).then((next) => {
            if (next !== undefined) {
              useApp.setState({ westock: next });
              useApp.getState().toast("已开启腾讯自选股实时行情", "info");
            }
          });
          return;
        case "composio":
          if (apps?.hasKey === true) {
            const slug = entry.target.slug;
            void call((h) => h.connectApp(slug)).then((link) => {
              if (link !== undefined) window.open(link.url, "_blank");
            });
            return;
          }
          setDrawer(entry.target);
          return;
        default:
          setDrawer(entry.target);
      }
    },
    [apps?.hasKey, previewPlugin, runWecom, wecom?.state],
  );

  const loading = socials === undefined && lark === undefined && apps === undefined;
  const modalSocial =
    modal?.kind === "social" ? socials?.find((s) => s.platform === modal.platform) : undefined;

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-canvas">
      <ConnectionsTopBar
        mode={mode}
        onMode={setMode}
        mineCount={myConnections.attention.length + myConnections.active.length}
        attentionCount={myConnections.attention.length}
        onAddLink={() => setModal({ kind: "plugin-link" })}
      />

      {mode === "mine" ? (
        <MyConnectionsView
          attention={myConnections.attention}
          active={myConnections.active}
          loading={loading}
          busyKey={busyKey}
          onOpen={setDrawer}
          onQuickAction={(item, checked) => void handleQuickAction(item, checked)}
          onDisconnect={(item) => void handleDisconnect(item)}
          onBrowse={() => setMode("discover")}
        />
      ) : (
        <DiscoverDirectoryView
          entries={filteredDirectory}
          filter={dirFilter}
          onFilter={(next) => {
            setDirFilter(next);
            if (next !== "plugin") setPluginCategory(undefined);
          }}
          query={dirQuery}
          onQuery={setDirQuery}
          pluginCategory={pluginCategory}
          onPluginCategory={setPluginCategory}
          catalog={catalog}
          catalogLoading={catalogLoading}
          lookingSource={lookingSource}
          hasComposioKey={apps?.hasKey === true}
          dingtalkUnavailable={dingtalk?.state === "unavailable"}
          onOpenDrawer={setDrawer}
          onQuickConnect={handleDirectoryConnect}
          onPreviewPlugin={(source) => void previewPlugin(source)}
          onManageComposioKey={() => setModal({ kind: "composio-key" })}
          onAddLink={() => setModal({ kind: "plugin-link" })}
        />
      )}

      {drawer !== undefined && (
        <ConnectionDrawer
          target={drawer}
          wecom={wecom}
          wecomBusy={wecomBusy}
          wecomError={wecomError}
          onWecomRun={(req, msg) => void runWecom(req, msg)}
          dingtalk={dingtalk}
          dingtalkBusy={dingtalkBusy}
          dingtalkProblem={dingtalkProblem}
          onDingTalkRun={(req) => void runDingTalk(req)}
          onOpenSocialModal={(s) => setModal({ kind: "social", platform: s.platform })}
          onOpenLarkModal={() => setModal({ kind: "lark" })}
          onGrantLark={(areas) => setModal({ kind: "lark", grant: areas })}
          onOpenDanjuanModal={() => setModal({ kind: "danjuan" })}
          onManageComposioKey={() => setModal({ kind: "composio-key" })}
          onClose={() => setDrawer(undefined)}
        />
      )}

      {modalSocial !== undefined && (
        <SocialConnectModal social={modalSocial} onClose={() => setModal(undefined)} />
      )}
      {modal?.kind === "lark" && lark !== undefined && (
        <LarkConnectModal lark={lark} grant={modal.grant} onClose={() => setModal(undefined)} />
      )}
      {modal?.kind === "danjuan" && danjuan !== undefined && (
        <DanjuanConnectModal danjuan={danjuan} onClose={() => setModal(undefined)} />
      )}
      {modal?.kind === "composio-key" && (
        <ComposioKeyModal hasKey={apps?.hasKey === true} onClose={() => setModal(undefined)} />
      )}
      {modal?.kind === "plugin-link" && (
        <PluginLinkModal
          looking={lookingSource !== undefined}
          onLook={(source) => void previewPlugin(source)}
          onClose={() => setModal(undefined)}
        />
      )}
      {modal?.kind === "plugin-consent" && (
        <PluginConsentModal
          preview={modal.preview}
          onInstalled={(pluginId) => {
            setModal(undefined);
            if (pluginId !== undefined) setDrawer({ kind: "plugin", id: pluginId });
          }}
          onClose={() => setModal(undefined)}
        />
      )}
    </div>
  );
}
