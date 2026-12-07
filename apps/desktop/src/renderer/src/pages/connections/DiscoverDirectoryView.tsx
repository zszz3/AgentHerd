// 发现与扩展: unified ChatGPT Apps / Raycast Store-style directory covering built-in apps,
// Composio cloud apps, and the official Claude Code plugin catalog with one consistent card grid.

import type { PluginCatalogEntry } from "@agentherd/host/api";
import { ChevronDown, ChevronRight, KeyRound, Loader2, Search, X } from "lucide-react";
import { useState } from "react";
import { Badge, Button } from "../../components/ui";
import type { DirectoryEntry, DiscoverFilter, DrawerTarget } from "../../connections";
import { catalogCategories } from "../../plugins";
import { ConnectionTile } from "./ConnectionPieces";

const FILTERS: readonly { id: DiscoverFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "builtin", label: "内置应用" },
  { id: "cloud", label: "云端应用" },
  { id: "plugin", label: "插件与技能" },
];

export function DiscoverDirectoryView({
  entries,
  filter,
  onFilter,
  query,
  onQuery,
  pluginCategory,
  onPluginCategory,
  catalog,
  catalogLoading,
  lookingSource,
  hasComposioKey,
  dingtalkUnavailable,
  onOpenDrawer,
  onQuickConnect,
  onPreviewPlugin,
  onManageComposioKey,
  onAddLink,
}: {
  entries: readonly DirectoryEntry[];
  filter: DiscoverFilter;
  onFilter: (f: DiscoverFilter) => void;
  query: string;
  onQuery: (q: string) => void;
  pluginCategory: string | undefined;
  onPluginCategory: (c: string | undefined) => void;
  catalog: readonly PluginCatalogEntry[] | undefined;
  catalogLoading: boolean;
  lookingSource: string | undefined;
  hasComposioKey: boolean;
  dingtalkUnavailable: boolean;
  onOpenDrawer: (target: DrawerTarget) => void;
  onQuickConnect: (entry: DirectoryEntry) => void;
  onPreviewPlugin: (source: string) => void;
  onManageComposioKey: () => void;
  onAddLink: () => void;
}) {
  const [showUnavailable, setShowUnavailable] = useState(false);
  const pluginCats = catalog !== undefined ? catalogCategories(catalog).slice(0, 8) : [];

  const handleCardClick = (entry: DirectoryEntry) => {
    if (entry.target.kind === "catalog-plugin") {
      if (entry.pluginSource !== undefined) onPreviewPlugin(entry.pluginSource);
      return;
    }
    onOpenDrawer(entry.target);
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 [scrollbar-gutter:stable]">
      <div className="mx-auto flex max-w-[1020px] flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1">
            {FILTERS.map((f) => {
              const active = filter === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => onFilter(f.id)}
                  className={`h-7 rounded-full px-3 font-medium text-xs transition-colors ${
                    active
                      ? "bg-accent-soft text-accent-text"
                      : "text-ink-muted hover:bg-hover hover:text-ink"
                  }`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {hasComposioKey && (
              <Button variant="ghost" size="sm" onClick={onManageComposioKey}>
                <KeyRound size={12} />
                Composio Key 已配
              </Button>
            )}
            <label className="flex h-8 w-[260px] items-center gap-2 rounded-lg border border-line bg-inset px-2.5 text-xs focus-within:border-accent">
              <Search size={13} className="shrink-0 text-ink-muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => onQuery(e.target.value)}
                placeholder="搜索应用、Notion、GitHub、插件…"
                className="min-w-0 flex-1 bg-transparent text-ink placeholder:text-ink-dim focus:outline-none"
              />
              {query !== "" && (
                <button
                  type="button"
                  aria-label="清除搜索"
                  onClick={() => onQuery("")}
                  className="text-ink-muted hover:text-ink"
                >
                  <X size={12} />
                </button>
              )}
            </label>
          </div>
        </div>

        {filter === "plugin" && pluginCats.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => onPluginCategory(undefined)}
              className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                pluginCategory === undefined
                  ? "bg-control font-medium text-ink"
                  : "text-ink-muted hover:bg-hover hover:text-ink"
              }`}
            >
              全部分类
            </button>
            {pluginCats.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => onPluginCategory(cat)}
                className={`rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                  pluginCategory === cat
                    ? "bg-control font-medium text-ink"
                    : "text-ink-muted hover:bg-hover hover:text-ink"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        )}

        {catalogLoading && (filter === "plugin" || filter === "all") && (
          <div className="flex items-center gap-2 text-ink-muted text-xs">
            <Loader2 size={12} className="animate-spin" />
            正在读取官方插件库…
          </div>
        )}

        {entries.length === 0 ? (
          catalogLoading ? (
            <div className="flex items-center justify-center gap-2 rounded-card border border-line bg-surface px-6 py-14 text-ink-muted text-xs">
              <Loader2 size={14} className="animate-spin" />
              正在读取官方插件库…
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 rounded-card border border-line bg-surface px-6 py-14 text-center text-ink-muted text-xs">
              <p>
                {query !== ""
                  ? `没有匹配「${query}」的应用或插件。`
                  : "暂未读取到官方插件列表，请稍后重试或直接从链接安装。"}
              </p>
              <div className="flex items-center gap-2 pt-1">
                {query !== "" && (
                  <Button variant="ghost" size="sm" onClick={() => onQuery("")}>
                    清除搜索
                  </Button>
                )}
                <Button size="sm" onClick={onAddLink}>
                  从 GitHub 链接安装插件
                </Button>
              </div>
            </div>
          )
        ) : (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {entries.map((entry) => {
              const tileTone = entry.active
                ? "green"
                : entry.expired
                  ? "amber"
                  : entry.kind === "cloud"
                    ? "blue"
                    : entry.kind === "plugin"
                      ? "purple"
                      : "gray";
              const loadingThis =
                entry.pluginSource !== undefined && lookingSource === entry.pluginSource;

              return (
                <div
                  key={entry.key}
                  className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3.5 transition-colors hover:border-line-strong hover:bg-control"
                >
                  <div className="flex items-center justify-between gap-2.5">
                    <button
                      type="button"
                      onClick={() => handleCardClick(entry)}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <ConnectionTile
                        tile={entry.tile}
                        logo={entry.logo}
                        tone={tileTone}
                        isPlugin={entry.kind === "plugin"}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-semibold text-ink text-md">{entry.name}</div>
                        <div className="truncate text-[11px] text-ink-muted">{entry.meta}</div>
                      </div>
                    </button>

                    <div className="shrink-0">
                      {entry.active ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleCardClick(entry)}
                          className="text-success-text hover:text-success-text"
                        >
                          已启用
                        </Button>
                      ) : entry.expired ? (
                        <Button variant="primary" size="sm" onClick={() => onQuickConnect(entry)}>
                          重连
                        </Button>
                      ) : entry.unavailable ? (
                        <Badge>{entry.pluginWhy !== undefined ? "不可装" : "不可用"}</Badge>
                      ) : entry.kind === "plugin" && entry.pluginSource !== undefined ? (
                        <Button
                          size="sm"
                          disabled={lookingSource !== undefined}
                          onClick={() => onPreviewPlugin(entry.pluginSource as string)}
                        >
                          {loadingThis ? (
                            <>
                              <Loader2 size={12} className="animate-spin" />
                              读取中
                            </>
                          ) : (
                            "安装"
                          )}
                        </Button>
                      ) : (
                        <Button size="sm" onClick={() => onQuickConnect(entry)}>
                          连接
                        </Button>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleCardClick(entry)}
                    className="line-clamp-2 text-left text-ink-muted text-xs leading-relaxed"
                  >
                    {entry.pluginWhy !== undefined
                      ? `暂不支持安装：${entry.pluginWhy}`
                      : entry.description}
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {dingtalkUnavailable && (filter === "all" || filter === "builtin") && query === "" && (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => setShowUnavailable((v) => !v)}
              className="inline-flex items-center gap-1 text-ink-muted text-xs hover:text-ink"
            >
              {showUnavailable ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>1 个当前版本未加载的内置应用（钉钉）</span>
            </button>
            {showUnavailable && (
              <div className="mt-2 flex items-center gap-3 rounded-card border border-line bg-surface px-4 py-3 opacity-75">
                <ConnectionTile tile="钉" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2 font-medium text-ink text-sm">
                    <span>钉钉</span>
                    <Badge>不可用</Badge>
                  </div>
                  <div className="mt-0.5 text-ink-muted text-xs">
                    当前版本未加载钉钉组件（加载后支持日程、文档、群聊与 AI 听记）。
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
