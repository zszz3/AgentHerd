// Slim 52px sticky top bar for 应用连接: switches cleanly between 我的连接 and 发现与扩展,
// with a single contextual primary/secondary action on the right.

import { Link2, Plus } from "lucide-react";
import { Button } from "../../components/ui";
import type { ConnectionsMode } from "../../connections";

export function ConnectionsTopBar({
  mode,
  onMode,
  mineCount,
  attentionCount,
  onAddLink,
}: {
  mode: ConnectionsMode;
  onMode: (mode: ConnectionsMode) => void;
  mineCount: number;
  attentionCount: number;
  onAddLink: () => void;
}) {
  return (
    <header className="app-drag flex h-[52px] shrink-0 items-center justify-between gap-3 border-line border-b bg-canvas px-5">
      <div className="app-no-drag flex min-w-0 items-center gap-3.5">
        <h1 className="shrink-0 font-semibold text-[15px] text-ink tracking-[-0.1px]">应用连接</h1>
        <div className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-inset p-0.5">
          <button
            type="button"
            onClick={() => onMode("mine")}
            className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 font-medium text-xs transition-colors ${
              mode === "mine"
                ? "bg-control text-ink shadow-[0_1px_2px_rgba(0,0,0,0.18)]"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            {attentionCount > 0 && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
            )}
            <span>我的连接</span>
            <span className="text-[11px] text-ink-muted tabular-nums">{mineCount}</span>
          </button>
          <button
            type="button"
            onClick={() => onMode("discover")}
            className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 font-medium text-xs transition-colors ${
              mode === "discover"
                ? "bg-control text-ink shadow-[0_1px_2px_rgba(0,0,0,0.18)]"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            <span>发现与扩展</span>
          </button>
        </div>
      </div>

      <div className="app-no-drag flex shrink-0 items-center gap-2">
        {mode === "mine" ? (
          <Button variant="primary" size="sm" onClick={() => onMode("discover")}>
            <Plus size={13} />
            添加连接
          </Button>
        ) : (
          <Button size="sm" onClick={onAddLink}>
            <Link2 size={13} />从 GitHub 链接添加
          </Button>
        )}
      </div>
    </header>
  );
}
