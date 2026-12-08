// 我的连接: clean, quiet Claude/Cursor-style unified list of only active or attention-needed
// connections. Clicking any row opens the right slide-over inspector drawer.

import { Activity, ArrowRight, Loader2, Plug } from "lucide-react";
import { Badge, Button, Switch } from "../../components/ui";
import type { DrawerTarget, MyConnectionItem } from "../../connections";
import { badgeTone, ConnectionTile } from "./ConnectionPieces";

function ConnectionListRow({
  item,
  busyKey,
  onOpen,
  onQuickAction,
  onDisconnect,
}: {
  item: MyConnectionItem;
  busyKey: string | undefined;
  onOpen: (target: DrawerTarget) => void;
  onQuickAction: (item: MyConnectionItem, nextChecked?: boolean) => void;
  onDisconnect: (item: MyConnectionItem) => void;
}) {
  const busy = busyKey === item.key;

  // Every connection can be turned off from its row, not only from the drawer behind 管理.
  const disconnect = item.disconnectable === true && (
    <Button variant="ghost" size="sm" disabled={busy} onClick={() => onDisconnect(item)}>
      断开
    </Button>
  );

  const renderAction = () => {
    switch (item.quickAction) {
      case "reconnect-social":
      case "reconnect-lark":
      case "reconnect-danjuan":
        return (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => onQuickAction(item)}>
            {item.quickAction === "reconnect-danjuan" ? "重新登录" : "重新扫码"}
          </Button>
        );
      case "test-social":
      case "test-lark":
      case "test-danjuan":
        return (
          <>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => onQuickAction(item)}>
              {busy ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
              测试
            </Button>
            <Button size="sm" onClick={() => onOpen(item.target)}>
              管理
            </Button>
          </>
        );
      case "toggle-westock":
      case "toggle-plugin":
      case "toggle-feeds":
        return (
          <>
            <Switch
              label={`${item.checked ? "关闭" : "开启"} ${item.name}`}
              checked={item.checked === true}
              disabled={busy}
              onChange={(checked) => onQuickAction(item, checked)}
            />
            <Button size="sm" onClick={() => onOpen(item.target)}>
              管理
            </Button>
          </>
        );
      default:
        return (
          <Button size="sm" onClick={() => onOpen(item.target)}>
            管理
          </Button>
        );
    }
  };

  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover">
      <button
        type="button"
        onClick={() => onOpen(item.target)}
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
      >
        <ConnectionTile
          tile={item.tile}
          logo={item.logo}
          tone={item.tone}
          isPlugin={item.target.kind === "plugin"}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-medium text-ink text-md">{item.name}</span>
            <Badge tone={badgeTone(item.badgeTone)}>{item.badgeText}</Badge>
            {item.extraBadge !== undefined && (
              <Badge tone={badgeTone(item.extraBadge.tone)}>{item.extraBadge.text}</Badge>
            )}
          </div>
          <div className="mt-0.5 truncate text-ink-muted text-xs">{item.subtitle}</div>
        </div>
      </button>
      <div className="flex shrink-0 items-center gap-2">
        {disconnect}
        {renderAction()}
      </div>
    </div>
  );
}

export function MyConnectionsView({
  attention,
  active,
  loading,
  busyKey,
  onOpen,
  onQuickAction,
  onDisconnect,
  onBrowse,
}: {
  attention: readonly MyConnectionItem[];
  active: readonly MyConnectionItem[];
  loading: boolean;
  busyKey: string | undefined;
  onOpen: (target: DrawerTarget) => void;
  onQuickAction: (item: MyConnectionItem, nextChecked?: boolean) => void;
  onDisconnect: (item: MyConnectionItem) => void;
  onBrowse: () => void;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 [scrollbar-gutter:stable]">
      <div className="mx-auto flex max-w-[820px] flex-col gap-6">
        {loading && attention.length === 0 && active.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-16 text-ink-muted text-sm">
            <Loader2 size={15} className="animate-spin" />
            正在读取连接状态…
          </div>
        ) : (
          <>
            {attention.length > 0 && (
              <section className="space-y-2">
                <div className="font-semibold text-warning-text text-xs">
                  需要处理 · {attention.length}
                </div>
                <div className="divide-y divide-line overflow-hidden rounded-card border border-warning/35 bg-surface">
                  {attention.map((item) => (
                    <ConnectionListRow
                      key={item.key}
                      item={item}
                      busyKey={busyKey}
                      onOpen={onOpen}
                      onQuickAction={onQuickAction}
                      onDisconnect={onDisconnect}
                    />
                  ))}
                </div>
              </section>
            )}

            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-ink-muted">已启用 · {active.length}</span>
                <span className="text-ink-dim">点任意一行查看审批边界、话术示例与详细设置</span>
              </div>

              {active.length > 0 ? (
                <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
                  {active.map((item) => (
                    <ConnectionListRow
                      key={item.key}
                      item={item}
                      busyKey={busyKey}
                      onOpen={onOpen}
                      onQuickAction={onQuickAction}
                      onDisconnect={onDisconnect}
                    />
                  ))}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 rounded-card border border-line bg-surface px-6 py-12 text-center">
                  <Plug size={20} strokeWidth={1.5} className="text-ink-muted" />
                  <p className="font-medium text-ink text-md">还没有已启用的连接</p>
                  <p className="text-ink-muted text-xs">
                    前往「发现与扩展」连接飞书、小红书、Obsidian、Notion 或安装插件。
                  </p>
                </div>
              )}
            </section>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line-strong border-dashed px-4 py-3 text-ink-muted text-xs">
              <span>
                还想接入企业微信、Obsidian、Notion、Gmail，或安装 Claude Code / Gemini CLI 插件？
              </span>
              <Button size="sm" onClick={onBrowse}>
                浏览全部目录
                <ArrowRight size={12} />
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
