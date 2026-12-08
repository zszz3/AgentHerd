// One article on the 文档 page (ADR 0108), like a Feishu document: always editable, saved as
// the owner types. Milkdown's Crepe edits the body as Markdown, so the file stays plain
// Markdown agents can read and write. Title and conclusion live in the YAML, so they are
// fields of their own. HTML blocks run in a sandboxed frame; SVG blocks show as pictures.

import "@milkdown/crepe/theme/common/style.css";
import type { DocView } from "@agentherd/host/api";
import { Crepe } from "@milkdown/crepe";
import { editorViewCtx } from "@milkdown/kit/core";
import { NodeSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import {
  Check,
  ChevronRight,
  Copy,
  FolderOpen,
  PanelLeftOpen,
  Pin,
  PinOff,
  TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { pictureAt } from "../doc-blocks";
import { docTarget, embedHtml, pictureSource, readingText, slug, whenText } from "../docs";
import { errorText, host } from "../store";
import { type Block, BlockMenu } from "./DocBlockMenu";

/** How long the page waits after the last keystroke before it saves. */
const SAVE_AFTER_MS = 700;

/** Tells the editor the pointer is here, as if it moved over the editor itself. */
function pointAt(view: EditorView | undefined, x: number, y: number): void {
  view?.dom.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: y }));
}

/** Chinese labels for Crepe's menus. */
const LABELS = {
  [Crepe.Feature.Placeholder]: {
    text: "输入文字，或者打 / 插入标题、列表、表格…",
    mode: "block" as const,
  },
  [Crepe.Feature.BlockEdit]: {
    textGroup: {
      label: "文字",
      text: { label: "正文" },
      h1: { label: "标题 1" },
      h2: { label: "标题 2" },
      h3: { label: "标题 3" },
      h4: null,
      h5: null,
      h6: null,
      quote: { label: "引用" },
      divider: { label: "分割线" },
    },
    listGroup: {
      label: "列表",
      bulletList: { label: "无序列表" },
      orderedList: { label: "有序列表" },
      taskList: { label: "待办" },
    },
    advancedGroup: {
      label: "其他",
      image: { label: "图片" },
      codeBlock: { label: "代码块" },
      table: { label: "表格" },
      math: null,
    },
  },
  [Crepe.Feature.ImageBlock]: {
    blockUploadPlaceholderText: "或者粘贴图片地址",
    blockCaptionPlaceholderText: "写一句图片说明",
    inlineUploadPlaceholderText: "或者粘贴图片地址",
    blockUploadButton: "选图片",
    inlineUploadButton: "选图片",
    blockConfirmButton: "好",
    inlineConfirmButton: "好",
  },
  [Crepe.Feature.LinkTooltip]: {
    inputPlaceholder: "粘贴或输入链接",
  },
};

function useDark(): boolean {
  const query = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return dark;
}

/** The grey cards drawn so far, so the picture menu does not offer to copy one as the picture. */
const notePictures = new Set<string>();

/** A grey card with a line of text, shown where a picture cannot be. */
function notePicture(text: string, dark: boolean): string {
  const shown = text.length > 60 ? `${text.slice(0, 59)}…` : text;
  const safe = shown.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const fill = dark ? "#2a2a2c" : "#f0f0f2";
  const ink = dark ? "#9a9aa0" : "#6b6b70";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="560" height="88"><rect width="560" height="88" rx="8" fill="${fill}"/><text x="280" y="49" text-anchor="middle" font-family="-apple-system,PingFang SC,sans-serif" font-size="14" fill="${ink}">${safe}</text></svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  notePictures.add(url);
  return url;
}

/** Whether an <img> on the page shows its picture, not a grey card saying it cannot. */
function showsPicture(img: HTMLImageElement): boolean {
  const src = img.getAttribute("src") ?? "";
  return src !== "" && !notePictures.has(src) && img.complete && img.naturalWidth > 0;
}

/**
 * `html` code blocks, drawn in sandboxed frames that cannot reach the app or the files. Crepe
 * cleans what a preview returns (DOMPurify drops frames), so a preview is an empty marker and
 * the frame is put into it afterwards.
 */
/** Heights frames told, by their HTML, so a frame drawn again starts at its height. */
const frameHeights = new Map<string, number>();
const frameSource = new WeakMap<HTMLIFrameElement, string>();

class HtmlFrames {
  private readonly html = new Map<string, string>();
  private next = 0;
  private readonly root: HTMLElement;
  private readonly dark: boolean;
  private readonly watch: MutationObserver;

  constructor(root: HTMLElement, dark: boolean) {
    this.root = root;
    this.dark = dark;
    this.watch = new MutationObserver(() => this.fill());
    this.watch.observe(root, { childList: true, subtree: true });
  }

  /** The marker a preview shows; its frame follows. */
  marker(html: string): string {
    const id = `f${this.next++}`;
    this.html.set(id, html);
    return `<div class="ah-doc-embed" data-frame="${id}"></div>`;
  }

  private fill(): void {
    for (const box of this.root.querySelectorAll<HTMLElement>(".ah-doc-embed[data-frame]")) {
      const id = box.dataset.frame ?? "";
      const html = this.html.get(id);
      if (html === undefined || box.querySelector("iframe") !== null) continue;
      const frame = document.createElement("iframe");
      frame.title = "HTML";
      frame.setAttribute("sandbox", "allow-scripts");
      frame.srcdoc = embedHtml(html, this.dark);
      frame.style.height = `${frameHeights.get(html) ?? 160}px`;
      frameSource.set(frame, html);
      box.append(frame);
    }
  }

  stop(): void {
    this.watch.disconnect();
    this.html.clear();
  }
}

/** An `svg` code block, drawn as a picture (an <img> runs no script). */
function svgPreview(svg: string): HTMLElement {
  const img = document.createElement("img");
  img.className = "ah-doc-svg";
  img.alt = "图";
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return img;
}

interface Heading {
  el: HTMLElement;
  level: number;
  text: string;
  /** Unique within the article, for React. */
  key: string;
}

/** The headings of the body as the editor draws them, top level first. */
function headingsIn(body: HTMLElement | null): Heading[] {
  const els = [...(body?.querySelectorAll<HTMLElement>(".ProseMirror > :is(h1, h2, h3)") ?? [])];
  const levels = els.map((el) => Number(el.tagName.slice(1)));
  const top = Math.min(...levels);
  return els
    .map((el, i) => {
      const text = el.textContent?.trim() ?? "";
      return { el, level: (levels[i] ?? top) - top, text, key: `${i}:${text}` };
    })
    .filter((h) => h.text !== "");
}

/**
 * The outline: a list on the left when the page is wide, dashes on the right that open on
 * hover when it is not. The heading in view is marked; a click scrolls to it.
 */
function DocToc({ headings, scroll }: { headings: Heading[]; scroll: HTMLElement | null }) {
  const [current, setCurrent] = useState(0);
  useEffect(() => {
    if (scroll === null) return;
    const look = () => {
      const top = scroll.getBoundingClientRect().top + 90;
      let at = 0;
      headings.forEach((h, i) => {
        if (h.el.getBoundingClientRect().top <= top) at = i;
      });
      setCurrent(at);
    };
    look();
    scroll.addEventListener("scroll", look, { passive: true });
    return () => scroll.removeEventListener("scroll", look);
  }, [scroll, headings]);
  if (headings.length < 3) return null;
  return (
    <nav className="ah-doc-toc" aria-label="目录">
      <div className="ah-doc-toc-dashes">
        {headings.map((h, i) => (
          <span key={h.key} className={`l${h.level}${i === current ? " on" : ""}`} />
        ))}
      </div>
      <div className="ah-doc-toc-list">
        <b>目录</b>
        {headings.map((h, i) => (
          <button
            key={h.key}
            type="button"
            className={`l${h.level}${i === current ? " on" : ""}`}
            onClick={() => h.el.scrollIntoView({ behavior: "smooth", block: "start" })}
          >
            {h.text}
          </button>
        ))}
      </div>
    </nav>
  );
}

type Status = "idle" | "typing" | "saving" | "saved" | "untitled" | "failed" | "conflict";

const STATUS_TEXT: Record<Status, string> = {
  idle: "",
  typing: "保存中…",
  saving: "保存中…",
  saved: "已保存",
  untitled: "写个标题才能保存",
  failed: "没保存上",
  conflict: "没保存：这篇刚被别人改过",
};

export function DocArticle({
  doc,
  root,
  focusTitle,
  onSaved,
  onOpenDoc,
  onPin,
  onShowLibrary,
}: {
  doc: DocView;
  root: string;
  /** A new article: the caret starts in the title. */
  focusTitle?: boolean;
  onSaved(next: DocView): void;
  onOpenDoc(id: string): void;
  onPin(on: boolean): void;
  /** Shown when the library is folded away. */
  onShowLibrary?(): void;
}) {
  const dark = useDark();
  const scroll = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const bodyEl = useRef<HTMLDivElement>(null);
  const titleEl = useRef<HTMLTextAreaElement>(null);
  const crepe = useRef<Crepe | undefined>(undefined);
  const view = useRef<EditorView | undefined>(undefined);
  // The block the handle stands beside, and the block menu when it is open.
  const handleBlock = useRef<Block | undefined>(undefined);
  const [menu, setMenu] = useState<{ block: Block; anchor: DOMRect } | undefined>();
  const closeMenu = useCallback(() => setMenu(undefined), []);

  const [title, setTitle] = useState(doc.title);
  const [summary, setSummary] = useState(doc.summary ?? "");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [problemsOpen, setProblemsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  // Bumped to draw the body again from the file (it changed on disk, nothing unsaved here).
  const [epoch, setEpoch] = useState(0);

  // What is on disk as far as this page knows: its stamp guards the next save.
  const stamp = useRef(doc.updated);
  const saved = useRef({ title: doc.title, summary: doc.summary ?? "", body: "" });
  const fields = useRef({ title: doc.title, summary: doc.summary ?? "" });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flight = useRef<Promise<void> | undefined>(undefined);
  // Typed but not yet handed to a save.
  const pending = useRef(false);
  // The file changed under unsaved typing: no saving until the owner picks a version.
  const blocked = useRef(false);
  const everSaved = useRef(false);
  // The text to draw the next editor with, when it is drawn again for a new theme.
  const carry = useRef<string | undefined>(undefined);
  const latest = useRef(doc);
  latest.current = doc;

  /** Saves what changed, one save at a time; the file's stamp guards against lost writes. */
  const save = useCallback(async (): Promise<void> => {
    clearTimeout(timer.current);
    if (flight.current !== undefined) {
      await flight.current;
      return save();
    }
    const editor = crepe.current;
    if (editor === undefined || blocked.current) return;
    const next = {
      title: fields.current.title.trim(),
      summary: fields.current.summary.trim(),
      body: editor.getMarkdown(),
    };
    const was = saved.current;
    // An empty title cannot be saved; the rest still is, under the title it had.
    const untitled = next.title === "";
    if (untitled) next.title = was.title;
    pending.current = false;
    if (next.title === was.title && next.summary === was.summary && next.body === was.body) {
      setStatus((s) =>
        untitled ? "untitled" : s !== "typing" ? s : everSaved.current ? "saved" : "idle",
      );
      return;
    }
    setStatus("saving");
    const id = latest.current.id;
    flight.current = (async () => {
      try {
        const view = await host().saveDoc(id, { ...next, since: stamp.current });
        stamp.current = view.updated;
        saved.current = next;
        everSaved.current = true;
        setStatus(untitled ? "untitled" : "saved");
        onSaved(view);
      } catch (err) {
        const text = errorText(err);
        if (/被改过了/.test(text)) {
          blocked.current = true;
          setStatus("conflict");
        } else {
          pending.current = true;
          setError(text);
          setStatus("failed");
        }
      } finally {
        flight.current = undefined;
      }
    })();
    await flight.current;
  }, [onSaved]);

  const changed = useCallback(() => {
    if (blocked.current) return;
    pending.current = true;
    setStatus("typing");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), SAVE_AFTER_MS);
  }, [save]);

  const keepChanged = useRef(changed);
  keepChanged.current = changed;
  const keepSave = useRef(save);
  keepSave.current = save;

  // The editor, made once per article and again when the file changed under a clean page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: made per article and per reload
  useEffect(() => {
    const el = bodyEl.current;
    if (el === null) return;
    const top = scroll.current?.scrollTop ?? 0;
    const base = doc.base;
    const carried = carry.current;
    carry.current = undefined;
    const frames = new HtmlFrames(el, dark);
    const editor = new Crepe({
      root: el,
      defaultValue: carried ?? doc.body,
      features: {
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.TopBar]: false,
        [Crepe.Feature.Latex]: false,
      },
      featureConfigs: {
        ...LABELS,
        // The system caret, as in Feishu, not Crepe's drawn one that turns into brackets
        // beside marks.
        [Crepe.Feature.Cursor]: { virtual: false },
        [Crepe.Feature.BlockEdit]: {
          ...LABELS[Crepe.Feature.BlockEdit],
          blockHandle: {
            getOffset: () => 6,
            getPlacement: () => "left",
            // Beside the block's first line, not centred on the block and its spacing.
            getPosition: ({ active, blockDom }) => {
              blockDom.dataset.empty = String(active.node.content.size === 0);
              handleBlock.current = { pos: active.$pos.pos, node: active.node };
              const r = active.el.getBoundingClientRect();
              const c = getComputedStyle(active.el);
              const top =
                r.top +
                (Number.parseFloat(c.borderTopWidth) || 0) +
                (Number.parseFloat(c.paddingTop) || 0);
              const height = Math.min(Number.parseFloat(c.lineHeight) || 26, r.height);
              return {
                x: r.left,
                y: top,
                left: r.left,
                top,
                right: r.right,
                bottom: top + height,
                width: r.width,
                height,
              };
            },
          },
        },
        [Crepe.Feature.ImageBlock]: {
          ...LABELS[Crepe.Feature.ImageBlock],
          // Pictures beside the article are read by main; the Markdown keeps its own path.
          proxyDomURL: async (url: string) => {
            if (/^data:image\//i.test(url)) return url;
            const target = docTarget(url, base, root);
            // The app does not load pictures from the web (its CSP); say so instead of a broken icon.
            if (target?.kind === "web")
              return notePicture(`网上的图片，App 里不显示：${url}`, dark);
            if (target?.kind !== "file") return notePicture(`看不了这张图：${url}`, dark);
            const data = await window.agentherd.docs?.readImage(target.path);
            return data ?? notePicture(`找不到图片：${url}`, dark);
          },
        },
        [Crepe.Feature.CodeMirror]: {
          // Light pages use CodeMirror's own light colours; dark ones Crepe's one-dark.
          ...(dark ? {} : { theme: [] }),
          searchPlaceholder: "搜索语言",
          noResultText: "没有这个语言",
          copyText: "复制",
          previewLabel: "预览",
          previewLoading: "正在画…",
          previewOnlyByDefault: true,
          previewToggleText: (only: boolean) => (only ? "改代码" : "收起代码"),
          renderPreview: (language: string, content: string) => {
            const lang = language.toLowerCase();
            if (content.trim() === "") return null;
            if (lang === "html") return frames.marker(content);
            if (lang === "svg") return svgPreview(content);
            return null;
          },
        },
      },
    });
    let live = true;
    let ready = false;
    const outline = () => {
      if (!live) return;
      const next = headingsIn(el);
      setHeadings((was) =>
        was.length === next.length &&
        was.every((h, i) => h.el === next[i]?.el && h.text === next[i]?.text)
          ? was
          : next,
      );
    };
    editor.on((listen) => {
      listen.markdownUpdated((_ctx, markdown) => {
        // Drawing the file is not an edit; only what happens after counts. Crepe also reports
        // an update right after it draws, with the same text: that is not an edit either.
        if (!ready) return;
        outline();
        if (!pending.current && markdown === saved.current.body) return;
        keepChanged.current();
      });
    });
    crepe.current = editor;
    // A click on the ⋮⋮ handle (not a drag) opens the block menu. Pressing it has already
    // selected the block (Milkdown's block plugin), so the selection names the block.
    const onHandle = (e: MouseEvent) => {
      const target = (e.target as Element | null)?.closest?.(
        ".milkdown-block-handle .operation-item",
      );
      const v = view.current;
      if (!target || target !== target.parentElement?.lastElementChild || v === undefined) return;
      const sel = v.state.selection;
      const block =
        sel instanceof NodeSelection ? { pos: sel.from, node: sel.node } : handleBlock.current;
      if (block !== undefined) setMenu({ block, anchor: target.getBoundingClientRect() });
    };
    // A right-click on a picture opens its menu there (copy the picture, its address), as in
    // Feishu. The window has no menu of its own, so without this a picture could not be copied.
    const onContext = (e: MouseEvent) => {
      const shown = (e.target as Element | null)?.closest?.(
        ".milkdown-image-block, .milkdown-image-inline",
      );
      const v = view.current;
      if (!shown || v === undefined) return;
      let block: Block | undefined;
      try {
        block = pictureAt(v.state.doc, v.posAtDOM(shown, 0));
      } catch {
        return;
      }
      if (block === undefined) return;
      e.preventDefault();
      v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, block.pos)));
      setMenu({ block, anchor: new DOMRect(e.clientX, e.clientY, 0, 0) });
    };
    // A double click on a drawing shows its code.
    const onDouble = (e: MouseEvent) => {
      const target = e.target as Element | null;
      const code = target?.closest?.(".milkdown-code-block");
      if (!code || !target?.closest(".preview-panel")) return;
      if (code.querySelector(":scope > .codemirror-host.hidden") === null) return;
      code.querySelector<HTMLButtonElement>(".preview-toggle-button")?.click();
    };
    // A code block or drawing keeps its pointer events to itself (its node view stops them), so
    // the block handle would not come to it; pass the pointer on to the editor.
    const onMove = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.(".milkdown-code-block")) pointAt(view.current, e.clientX, e.clientY);
    };
    el.addEventListener("click", onHandle);
    el.addEventListener("contextmenu", onContext);
    el.addEventListener("dblclick", onDouble);
    el.addEventListener("pointermove", onMove, true);
    void editor.create().then(() => {
      if (!live) return;
      ready = true;
      view.current = editor.editor.ctx.get(editorViewCtx);
      // Carried text may hold unsaved typing, so what was saved stays the baseline.
      if (carried === undefined) saved.current = { ...saved.current, body: editor.getMarkdown() };
      outline();
      if (scroll.current !== null) scroll.current.scrollTop = top;
    });
    return () => {
      live = false;
      frames.stop();
      el.removeEventListener("click", onHandle);
      el.removeEventListener("contextmenu", onContext);
      el.removeEventListener("dblclick", onDouble);
      el.removeEventListener("pointermove", onMove, true);
      view.current = undefined;
      handleBlock.current = undefined;
      setMenu(undefined);
      // Leaving with changes not yet saved: save them on the way out.
      if (pending.current) void keepSave.current();
      void Promise.resolve(flight.current).then(() => {
        if (crepe.current === editor) crepe.current = undefined;
        void editor.destroy();
      });
    };
  }, [doc.id, epoch]);

  // Code colours and HTML frames are drawn for one theme: draw the body again, as it is now.
  const theme = useRef(dark);
  useEffect(() => {
    if (theme.current === dark) return;
    theme.current = dark;
    carry.current = crepe.current?.getMarkdown();
    setEpoch((e) => e + 1);
  }, [dark]);

  // A new article starts at its top; a new one with the caret in its title.
  // biome-ignore lint/correctness/useExhaustiveDependencies: per article
  useEffect(() => {
    scroll.current?.scrollTo({ top: 0 });
    if (focusTitle) titleEl.current?.focus();
  }, [doc.id]);

  // The file changed on disk (an agent wrote it). A clean page shows the new text; a page with
  // unsaved typing keeps it and asks.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new stamp matters
  useEffect(() => {
    if (doc.updated === stamp.current || flight.current !== undefined) return;
    if (pending.current) {
      blocked.current = true;
      setStatus("conflict");
      return;
    }
    reload();
  }, [doc.updated]);

  const reload = () => {
    const d = latest.current;
    clearTimeout(timer.current);
    pending.current = false;
    blocked.current = false;
    stamp.current = d.updated;
    fields.current = { title: d.title, summary: d.summary ?? "" };
    saved.current = { title: d.title, summary: d.summary ?? "", body: "" };
    setTitle(d.title);
    setSummary(d.summary ?? "");
    setStatus("idle");
    setEpoch((n) => n + 1);
  };

  // Links: a click opens them, like Feishu. Other articles open here; files in their app.
  useEffect(() => {
    const el = bodyEl.current;
    if (el === null) return;
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a");
      if (a === null || a === undefined || !el.contains(a)) return;
      e.preventDefault();
      const target = docTarget(a.getAttribute("href") ?? "", latest.current.base, root);
      if (target === undefined) return;
      if (target.kind === "web") window.open(target.url, "_blank");
      else if (target.kind === "doc") onOpenDoc(target.id);
      else if (target.kind === "file") window.agentherd.docs?.open(target.path);
      else
        headingsIn(el)
          .find((h) => slug(h.text) === slug(target.id))
          ?.el.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, [root, onOpenDoc]);

  // HTML frames tell their height and the pointer; ⌘S saves now; leaving the window saves too.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const at = (e.data as { ahDocPointer?: unknown } | null)?.ahDocPointer;
      if (Array.isArray(at) && typeof at[0] === "number" && typeof at[1] === "number") {
        for (const frame of bodyEl.current?.querySelectorAll("iframe") ?? []) {
          if (frame.contentWindow !== e.source) continue;
          const r = frame.getBoundingClientRect();
          pointAt(view.current, r.left + at[0], r.top + at[1]);
        }
        return;
      }
      const h = (e.data as { ahDocHeight?: unknown } | null)?.ahDocHeight;
      if (typeof h !== "number" || h <= 0) return;
      for (const frame of bodyEl.current?.querySelectorAll("iframe") ?? []) {
        if (frame.contentWindow !== e.source) continue;
        const px = Math.min(Math.ceil(h), 2400);
        frame.style.height = `${px}px`;
        const html = frameSource.get(frame);
        if (html !== undefined) frameHeights.set(html, px);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void keepSave.current();
      }
    };
    const onBlur = () => {
      if (pending.current) void keepSave.current();
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const edit = (next: { title?: string; summary?: string }) => {
    fields.current = { ...fields.current, ...next };
    if (next.title !== undefined) setTitle(next.title);
    if (next.summary !== undefined) setSummary(next.summary);
    changed();
  };

  const copy = () => {
    const text = crepe.current?.getMarkdown() ?? doc.body;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  // No writer: the library is the owner's alone, and agents filled `by` and `agent` with
  // guesses (the owner's Feishu name, a model that did not write it).
  const meta = [
    doc.created === undefined ? undefined : `写于 ${doc.created}`,
    `更新于 ${whenText(doc.updated)}`,
    readingText(doc.chars),
    doc.versions > 1 ? `${doc.versions} 个版本` : undefined,
  ].filter((x): x is string => x !== undefined && x !== "");

  return (
    <div className="ah-doc-pane">
      <div className="app-drag ah-doc-topbar">
        {onShowLibrary !== undefined && (
          <button
            type="button"
            className="ah-doc-icon"
            title="展开文档列表"
            onClick={onShowLibrary}
          >
            <PanelLeftOpen size={16} />
          </button>
        )}
        <div className="ah-doc-crumb">
          {doc.folder !== "" && (
            <>
              {doc.folder.split("/").join(" / ")}
              <span>/</span>
            </>
          )}
          <b>{title.trim() || "未命名"}</b>
        </div>
        <span className={`ah-doc-status ${status}`} title={status === "failed" ? error : undefined}>
          {status === "saved" && <Check size={12} />}
          {STATUS_TEXT[status]}
          {status === "failed" && (
            <button type="button" onClick={() => void save()}>
              重试
            </button>
          )}
        </span>
        <div className="ah-doc-tools">
          <button
            type="button"
            className="ah-doc-icon"
            title={doc.pinned ? "取消置顶" : "置顶"}
            onClick={() => onPin(!doc.pinned)}
          >
            {doc.pinned ? <PinOff size={15} /> : <Pin size={15} />}
          </button>
          <button
            type="button"
            className="ah-doc-icon"
            title="在 Finder 中显示"
            onClick={() => window.agentherd.docs?.reveal(doc.path)}
          >
            <FolderOpen size={15} />
          </button>
          <button type="button" className="ah-doc-icon" title="复制 Markdown" onClick={copy}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
      </div>
      <DocToc headings={headings} scroll={scrollEl} />
      <div
        className="ah-doc-scroll"
        ref={(el) => {
          scroll.current = el;
          setScrollEl(el);
        }}
      >
        <article className="ah-doc">
          {status === "conflict" && (
            <div className="ah-doc-conflict">
              <TriangleAlert size={14} />
              <span>这篇刚被别人（多半是写它的 Agent）改过，你这里的改动还没存进去。</span>
              <button type="button" onClick={copy}>
                复制我这版
              </button>
              <button type="button" className="primary" onClick={reload}>
                看新的
              </button>
            </div>
          )}
          <textarea
            ref={titleEl}
            className="ah-doc-title"
            rows={1}
            value={title}
            placeholder="请输入标题"
            onChange={(e) => edit({ title: e.target.value.replace(/\n/g, "") })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                bodyEl.current?.querySelector<HTMLElement>(".ProseMirror")?.focus();
              }
            }}
          />
          <div className="ah-doc-meta">
            {doc.draft && <span className="ah-doc-draft">还在写</span>}
            {meta.map((m) => (
              <span key={m}>{m}</span>
            ))}
            {doc.meta.tags.map((t) => (
              <span key={`#${t}`} className="ah-doc-tag">
                {t}
              </span>
            ))}
          </div>
          <div className="ah-doc-summary">
            <span className="ah-doc-summary-mark" aria-hidden="true">
              💡
            </span>
            <textarea
              rows={1}
              value={summary}
              placeholder="一两句话写清结论（可以不填）"
              onChange={(e) => edit({ summary: e.target.value })}
            />
          </div>
          {doc.problems.length > 0 && (
            <div className={`ah-doc-problems${problemsOpen ? " open" : ""}`}>
              <button type="button" onClick={() => setProblemsOpen(!problemsOpen)}>
                <TriangleAlert size={13} />
                这篇有 {doc.problems.length} 处没写好，可以让主管叫写它的任务改
                <ChevronRight size={13} className="ah-doc-problems-caret" />
              </button>
              {problemsOpen && (
                <ul>
                  {doc.problems.slice(0, 8).map((p) => (
                    <li key={`${p.line}:${p.text}`}>
                      {p.line === undefined ? "" : `第 ${p.line} 行：`}
                      {p.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="ah-doc-body" ref={bodyEl} />
        </article>
      </div>
      {menu !== undefined && view.current !== undefined && (
        <BlockMenu
          view={view.current}
          block={menu.block}
          anchor={menu.anchor}
          picture={{
            source: (src) => pictureSource(src, latest.current.base, root),
            shows: showsPicture,
          }}
          onClose={closeMenu}
        />
      )}
    </div>
  );
}
