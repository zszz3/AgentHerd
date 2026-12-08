// 文档 (ADR 0108): the library of articles the Herder and tasks wrote, and the one being read.

import type { DocEntry, DocsTree, DocView } from "@agentherd/host/api";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderOpen,
  MoreHorizontal,
  PanelLeftClose,
  Pin,
  Plus,
  Search,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DocArticle } from "../components/DocArticle";
import { Modal } from "../components/Modal";
import { Button, inputClass } from "../components/ui";
import {
  DOCS_SIDE_DEFAULT,
  DOCS_SIDE_MAX,
  DOCS_SIDE_MIN,
  type FolderNode,
  fitDocsSide,
  foldersOf,
  libraryTree,
  searchDocs,
} from "../docs";
import { call, useApp } from "../store";
import "./docs.css";

const OPEN_KEY = "agentherd.docs.open";
const LAST_KEY = "agentherd.docs.last";
const FOLDED_KEY = "agentherd.docs.folded";
const SIDE_WIDTH_KEY = "agentherd.docs.sideWidth";

function saved<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function keep(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private storage off: nothing is remembered.
  }
}

type Menu = { id: string; kind: "doc" | "folder" | "new"; x: number; y: number };
type Ask =
  | { kind: "new-doc"; folder: string }
  | { kind: "new-folder"; parent: string }
  | { kind: "rename"; id: string; name: string; folder: boolean }
  | { kind: "move"; id: string; title: string }
  | { kind: "remove"; id: string; title: string; folder: boolean };

function NameDialog({
  title,
  start,
  action,
  onClose,
  onDone,
}: {
  title: string;
  start: string;
  action: string;
  onClose(): void;
  onDone(name: string): void;
}) {
  const [name, setName] = useState(start);
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button
            variant="primary"
            disabled={name.trim() === ""}
            onClick={() => onDone(name.trim())}
          >
            {action}
          </Button>
        </>
      }
    >
      <input
        autoFocus
        className={`${inputClass} w-full`}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && name.trim() !== "") onDone(name.trim());
        }}
      />
    </Modal>
  );
}

export function DocsPage() {
  const tree = useApp((s) => s.docs);
  const [selected, setSelected] = useState<string | undefined>(() =>
    saved<string | undefined>(LAST_KEY, undefined),
  );
  const [open, setOpen] = useState<Set<string>>(() => new Set(saved<string[]>(OPEN_KEY, [])));
  const [doc, setDoc] = useState<DocView | undefined>(undefined);
  // A new article opens with the caret in its title.
  const fresh = useRef<string | undefined>(undefined);
  // The library folded away, so the article has the whole width.
  const [folded, setFolded] = useState(() => saved<boolean>(FOLDED_KEY, false));
  const fold = (on: boolean) => {
    setFolded(on);
    keep(FOLDED_KEY, on);
  };
  const [sideWidth, setSideWidth] = useState(() =>
    fitDocsSide(saved<number>(SIDE_WIDTH_KEY, DOCS_SIDE_DEFAULT)),
  );
  const [resizing, setResizing] = useState(false);
  const docsEl = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{ startX: number; startWidth: number } | undefined>(undefined);
  const applySideWidth = useCallback((next: number, persist = true) => {
    const clamped = fitDocsSide(next, docsEl.current?.clientWidth);
    setSideWidth(clamped);
    if (persist) keep(SIDE_WIDTH_KEY, clamped);
  }, []);
  const onResizeDown = (e: ReactPointerEvent<HTMLHRElement>) => {
    if (e.button !== 0 || folded) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic pointer event in tests: no capture needed
    }
    resizeRef.current = { startX: e.clientX, startWidth: sideWidth };
    setResizing(true);
  };
  const onResizeMove = (e: ReactPointerEvent<HTMLHRElement>) => {
    const r = resizeRef.current;
    if (r === undefined) return;
    applySideWidth(r.startWidth + (e.clientX - r.startX), false);
  };
  const onResizeUp = (e: ReactPointerEvent<HTMLHRElement>) => {
    const r = resizeRef.current;
    if (r === undefined) return;
    resizeRef.current = undefined;
    setResizing(false);
    applySideWidth(r.startWidth + (e.clientX - r.startX), true);
  };
  const resetSideWidth = () => applySideWidth(DOCS_SIDE_DEFAULT, true);
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<Menu | undefined>(undefined);
  const [ask, setAsk] = useState<Ask | undefined>(undefined);
  const search = useRef<HTMLInputElement>(null);

  const apply = useCallback((next: DocsTree | undefined) => {
    if (next !== undefined) useApp.setState({ docs: next });
  }, []);

  useEffect(() => {
    void call((h) => h.docs()).then(apply);
  }, [apply]);

  const select = useCallback((id: string | undefined) => {
    setSelected(id);
    keep(LAST_KEY, id);
    if (id === undefined) return;
    setOpen((was) => {
      const next = new Set([...was, ...foldersOf(id)]);
      keep(OPEN_KEY, [...next]);
      return next;
    });
  }, []);

  // The pet asked to show an article (ADR 0108); the store kept it until this page showed.
  const asked = useApp((s) => s.openDoc);
  useEffect(() => {
    if (asked === undefined) return;
    setQuery("");
    select(asked);
    useApp.setState({ openDoc: undefined });
  }, [asked, select]);

  const entry = tree?.docs.find((d) => d.id === selected);
  const current = selected !== undefined && entry !== undefined ? selected : tree?.docs[0]?.id;
  const stamp = tree?.docs.find((d) => d.id === current)?.updated;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed file (its stamp) reloads the article
  useEffect(() => {
    if (current === undefined) {
      setDoc(undefined);
      return;
    }
    if (current !== fresh.current) fresh.current = undefined;
    let live = true;
    void call((h) => h.doc(current)).then((d) => {
      if (!live) return;
      // The article's own saves already gave this page what is on disk.
      setDoc((was) =>
        was !== undefined &&
        d !== undefined &&
        was.id === d.id &&
        was.updated === d.updated &&
        was.versions === d.versions
          ? was
          : d,
      );
    });
    return () => {
      live = false;
    };
  }, [current, stamp]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (menu === undefined) return;
    const close = () => setMenu(undefined);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [menu]);

  const library = useMemo(() => (tree === undefined ? undefined : libraryTree(tree)), [tree]);
  const found = useMemo(
    () => (tree === undefined ? [] : searchDocs(tree.docs, query)),
    [tree, query],
  );
  const pinned = useMemo(
    () =>
      (tree?.pinned ?? [])
        .map((id) => tree?.docs.find((d) => d.id === id))
        .filter((d): d is DocEntry => d !== undefined),
    [tree],
  );

  const toggle = (path: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      keep(OPEN_KEY, [...next]);
      return next;
    });

  const showMenu = (
    e: { clientX: number; clientY: number; stopPropagation(): void },
    id: string,
    kind: Menu["kind"],
  ) => {
    e.stopPropagation();
    setMenu({ id, kind, x: e.clientX, y: e.clientY });
  };

  const finish = async (a: Ask, name?: string) => {
    setAsk(undefined);
    switch (a.kind) {
      case "new-doc": {
        const r = await call((h) => h.createDoc(a.folder, name ?? ""));
        if (r !== undefined) {
          fresh.current = r.id;
          apply(r.tree);
          select(r.id);
        }
        return;
      }
      case "new-folder": {
        const r = await call((h) => h.createDocFolder(a.parent, name ?? ""));
        if (r !== undefined) {
          apply(r.tree);
          toggle(r.id);
        }
        return;
      }
      case "rename": {
        const r = await call((h) => h.renameDoc(a.id, name ?? ""));
        if (r !== undefined) {
          apply(r.tree);
          if (current === a.id) select(r.id);
        }
        return;
      }
      case "move": {
        const r = await call((h) => h.moveDoc(a.id, name ?? ""));
        if (r !== undefined) {
          apply(r.tree);
          if (current === a.id) select(r.id);
        }
        return;
      }
      case "remove":
        apply(await call((h) => h.removeDoc(a.id)));
        if (current === a.id || current?.startsWith(`${a.id}/`)) select(undefined);
    }
  };

  const pin = async (id: string, on: boolean) => apply(await call((h) => h.pinDoc(id, on)));

  const docRow = (d: DocEntry, depth: number, top = false): ReactNode => (
    <div
      key={`${top ? "p" : "d"}:${d.id}`}
      className={`ah-docs-leaf${d.id === current ? " cur" : ""}`}
      style={{ paddingLeft: 8 + depth * 14 + (top ? 0 : 18) }}
    >
      <button
        type="button"
        className="ah-docs-leaf-main"
        onClick={() => select(d.id)}
        title={d.summary ?? d.title}
      >
        {top ? (
          <Pin size={14} className="ah-docs-ic" />
        ) : (
          <FileText size={14} className="ah-docs-ic" />
        )}
        <span className="ah-docs-lt">{d.title}</span>
        {d.draft && <span className="ah-docs-dot" title="还在写" />}
      </button>
      {!top && (
        <button
          type="button"
          className="ah-docs-act"
          aria-label="更多"
          onClick={(e) => showMenu(e, d.id, "doc")}
        >
          <MoreHorizontal size={14} />
        </button>
      )}
    </div>
  );

  const folderRow = (f: FolderNode, depth: number): ReactNode => {
    const isOpen = open.has(f.path);
    return (
      <div key={`f:${f.path}`}>
        <div className="ah-docs-folder" style={{ paddingLeft: 4 + depth * 14 }}>
          <button type="button" className="ah-docs-leaf-main" onClick={() => toggle(f.path)}>
            {isOpen ? (
              <ChevronDown size={13} className="ah-docs-caret" />
            ) : (
              <ChevronRight size={13} className="ah-docs-caret" />
            )}
            {isOpen ? (
              <FolderOpen size={14} className="ah-docs-ic" />
            ) : (
              <Folder size={14} className="ah-docs-ic" />
            )}
            <span className="ah-docs-lt">{f.name}</span>
            <em>{f.total}</em>
          </button>
          <button
            type="button"
            className="ah-docs-act"
            aria-label="在这里新建文档"
            title="在这里新建文档"
            onClick={(e) => {
              e.stopPropagation();
              setAsk({ kind: "new-doc", folder: f.path });
            }}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="ah-docs-act"
            aria-label="更多"
            onClick={(e) => showMenu(e, f.path, "folder")}
          >
            <MoreHorizontal size={14} />
          </button>
        </div>
        {isOpen && (
          <>
            {f.folders.map((c) => folderRow(c, depth + 1))}
            {f.docs.map((d) => docRow(d, depth + 1))}
          </>
        )}
      </div>
    );
  };

  const menuEntry = menu === undefined ? undefined : tree?.docs.find((d) => d.id === menu.id);
  const menuFolder = menu?.kind === "folder" ? menu.id : (menuEntry?.folder ?? "");

  return (
    <div
      ref={docsEl}
      className={`ah-docs${folded ? " folded" : ""}${resizing ? " resizing" : ""}`}
      style={{ "--ah-docs-side": `${sideWidth}px` } as CSSProperties}
    >
      <aside className="ah-docs-side">
        <div className="app-drag ah-docs-head">
          <b>文档</b>
          <button type="button" title="收起文档列表" onClick={() => fold(true)}>
            <PanelLeftClose size={15} />
          </button>
        </div>
        <label className="ah-docs-search">
          <Search size={13} />
          <input
            ref={search}
            value={query}
            placeholder="搜索文档"
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>⌘K</kbd>
        </label>
        <button
          type="button"
          className="ah-docs-new"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            e.stopPropagation();
            setMenu({ id: entry?.folder ?? "", kind: "new", x: r.left, y: r.bottom + 4 });
          }}
        >
          <Plus size={14} />
          新建
        </button>
        <div className="ah-docs-list">
          {query.trim() !== "" ? (
            <>
              <div className="ah-docs-label">找到 {found.length} 篇</div>
              {found.map((d) => docRow(d, 0))}
            </>
          ) : (
            <>
              {pinned.length > 0 && (
                <>
                  <div className="ah-docs-label">置顶</div>
                  {pinned.map((d) => docRow(d, 0, true))}
                </>
              )}
              <div className="ah-docs-label">全部</div>
              {library?.folders.map((f) => folderRow(f, 0))}
              {library?.docs.map((d) => docRow(d, -1))}
              {tree !== undefined && tree.docs.length === 0 && tree.folders.length === 0 && (
                <p className="ah-docs-empty">
                  还没有文档。跟主管说「把结果写成一篇文档」，写好就会出现在这里。
                </p>
              )}
            </>
          )}
        </div>
        {tree !== undefined && !tree.versioned && (
          <p className="ah-docs-note">没装 Git，改动不会留版本。</p>
        )}
        {!folded && (
          <hr
            aria-orientation="vertical"
            aria-label="拖动调整文档列表宽度"
            aria-valuemin={DOCS_SIDE_MIN}
            aria-valuemax={DOCS_SIDE_MAX}
            aria-valuenow={sideWidth}
            tabIndex={0}
            title="左右拖动调整宽度，双击恢复默认"
            className={`app-no-drag ah-docs-resizer${resizing ? " active" : ""}`}
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeUp}
            onPointerCancel={onResizeUp}
            onDoubleClick={resetSideWidth}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                applySideWidth(sideWidth - 16);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                applySideWidth(sideWidth + 16);
              }
            }}
          />
        )}
      </aside>
      <section className="ah-docs-main relative">
        {doc !== undefined && tree !== undefined ? (
          <DocArticle
            key={doc.id}
            doc={doc}
            root={tree.root}
            focusTitle={fresh.current === doc.id}
            onSaved={(next) => setDoc((was) => (was?.id === next.id ? next : was))}
            onOpenDoc={select}
            onPin={(on) => void pin(doc.id, on)}
            onShowLibrary={folded ? () => fold(false) : undefined}
          />
        ) : (
          <>
            <div className="app-drag absolute inset-x-0 top-0 h-12" aria-hidden="true" />
            <div className="ah-docs-blank">
              <FileText size={28} strokeWidth={1.5} />
              <p>{tree === undefined ? "正在读文档…" : "选一篇文档来读"}</p>
              {tree !== undefined && (
                <span>文档都放在 {tree.root}，Agent 写的就是普通的 Markdown 文件</span>
              )}
            </div>
          </>
        )}
      </section>
      {menu?.kind === "new" && (
        <div className="app-no-drag ah-docs-menu" style={{ left: menu.x, top: menu.y }}>
          <button type="button" onClick={() => setAsk({ kind: "new-doc", folder: menu.id })}>
            新建文档
            {menu.id === "" ? "" : `（放在「${menu.id.slice(menu.id.lastIndexOf("/") + 1)}」里）`}
          </button>
          <button type="button" onClick={() => setAsk({ kind: "new-folder", parent: "" })}>
            新建文件夹
          </button>
        </div>
      )}
      {menu !== undefined && menu.kind !== "new" && (
        <div className="app-no-drag ah-docs-menu" style={{ left: menu.x, top: menu.y }}>
          <button type="button" onClick={() => setAsk({ kind: "new-doc", folder: menuFolder })}>
            新建文档
          </button>
          <button type="button" onClick={() => setAsk({ kind: "new-folder", parent: menuFolder })}>
            新建子文件夹
          </button>
          <hr />
          {menuEntry !== undefined && (
            <button type="button" onClick={() => void pin(menuEntry.id, !menuEntry.pinned)}>
              {menuEntry.pinned ? "取消置顶" : "置顶"}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              setAsk({
                kind: "rename",
                id: menu.id,
                name: menuEntry?.title ?? menu.id.slice(menu.id.lastIndexOf("/") + 1),
                folder: menu.kind === "folder",
              })
            }
          >
            重命名
          </button>
          <button
            type="button"
            onClick={() =>
              setAsk({ kind: "move", id: menu.id, title: menuEntry?.title ?? menu.id })
            }
          >
            移动到…
          </button>
          <button
            type="button"
            onClick={() =>
              tree !== undefined && window.agentherd.docs?.reveal(`${tree.root}/${menu.id}`)
            }
          >
            在 Finder 中显示
          </button>
          <hr />
          <button
            type="button"
            className="danger"
            onClick={() =>
              setAsk({
                kind: "remove",
                id: menu.id,
                title: menuEntry?.title ?? menu.id,
                folder: menu.kind === "folder",
              })
            }
          >
            删除
          </button>
        </div>
      )}
      {ask?.kind === "new-doc" && (
        <NameDialog
          title="新建文档"
          start=""
          action="新建"
          onClose={() => setAsk(undefined)}
          onDone={(n) => void finish(ask, n)}
        />
      )}
      {ask?.kind === "new-folder" && (
        <NameDialog
          title="新建文件夹"
          start=""
          action="新建"
          onClose={() => setAsk(undefined)}
          onDone={(n) => void finish(ask, n)}
        />
      )}
      {ask?.kind === "rename" && (
        <NameDialog
          title={ask.folder ? "重命名文件夹" : "重命名文档"}
          start={ask.name}
          action="改名"
          onClose={() => setAsk(undefined)}
          onDone={(n) => void finish(ask, n)}
        />
      )}
      {ask?.kind === "move" && (
        <Modal title={`把「${ask.title}」移到`} onClose={() => setAsk(undefined)}>
          <div className="ah-docs-move">
            {["", ...(tree?.folders.map((f) => f.path) ?? [])]
              .filter((p) => p !== ask.id && !p.startsWith(`${ask.id}/`))
              .map((p) => (
                <button key={p || "top"} type="button" onClick={() => void finish(ask, p)}>
                  <Folder size={14} />
                  {p === "" ? "最外层" : p}
                </button>
              ))}
          </div>
        </Modal>
      )}
      {ask?.kind === "remove" && (
        <Modal
          title={`删掉${ask.folder ? "文件夹" : ""}「${ask.title}」？`}
          description={ask.folder ? "里面的文档也一起删掉。" : "图片和它旁边的文件也一起删掉。"}
          onClose={() => setAsk(undefined)}
          footer={
            <>
              <Button onClick={() => setAsk(undefined)}>取消</Button>
              <Button variant="danger" onClick={() => void finish(ask)}>
                删除
              </Button>
            </>
          }
        >
          <p className="text-ink-muted text-md">
            删掉以前的版本还留在文档文件夹的 Git 记录里，需要时可以找回来。
          </p>
        </Modal>
      )}
    </div>
  );
}
