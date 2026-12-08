// The block menu of the 文档 page, like Feishu's (ADR 0108): a click on a block's ⋮⋮ handle opens
// it. The top row turns the block into another kind; below it copy, cut, duplicate, insert a
// line below, show a drawing's code, and delete. What each does is in ../doc-blocks.ts. A
// picture's menu (also on a right-click) starts with its address and copying the picture itself.

import { NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import {
  ArrowDownToLine,
  Copy,
  CopyPlus,
  ExternalLink,
  FolderOpen,
  Heading1,
  Heading2,
  Heading3,
  ImageDown,
  Link,
  List,
  ListOrdered,
  ListTodo,
  type LucideIcon,
  Pencil,
  Scissors,
  SquareCode,
  TextQuote,
  Trash2,
  Type,
} from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  type Block,
  type BlockKind,
  copyBlock,
  copyPicture,
  deleteBlock,
  duplicateBlock,
  insertBelow,
  kindOf,
  PICTURES,
  TURNABLE,
  turnInto,
} from "../doc-blocks";
import type { PictureSource } from "../docs";
import { useApp } from "../store";

export type { Block } from "../doc-blocks";

const KINDS: { kind: BlockKind; label: string; Icon: LucideIcon }[] = [
  { kind: "text", label: "正文", Icon: Type },
  { kind: "h1", label: "标题 1", Icon: Heading1 },
  { kind: "h2", label: "标题 2", Icon: Heading2 },
  { kind: "h3", label: "标题 3", Icon: Heading3 },
  { kind: "bullet", label: "无序列表", Icon: List },
  { kind: "ordered", label: "有序列表", Icon: ListOrdered },
  { kind: "task", label: "待办", Icon: ListTodo },
  { kind: "quote", label: "引用", Icon: TextQuote },
  { kind: "code", label: "代码块", Icon: SquareCode },
];

type Props = {
  view: EditorView;
  block: Block;
  /** The handle that was clicked, or the point right-clicked; the menu opens under it. */
  anchor: DOMRect;
  /** For a picture: where its address points, and whether its <img> shows the picture itself. */
  picture: {
    source(src: string): PictureSource | undefined;
    shows(img: HTMLImageElement): boolean;
  };
  onClose: () => void;
};

/** The picture's own items: its address, copying the picture or the address, showing the file. */
function pictureItems(
  block: Block,
  dom: Node | null,
  picture: Props["picture"],
  item: (label: string, Icon: LucideIcon, f: () => void) => ReactNode,
) {
  const src = String(block.node.attrs.src ?? "").trim();
  const source = src === "" ? undefined : picture.source(src);
  const img =
    dom instanceof HTMLImageElement
      ? dom
      : dom instanceof HTMLElement
        ? dom.querySelector<HTMLImageElement>("img")
        : null;
  const toast = (text: string, kind: "info" | "error") => useApp.getState().toast(text, kind);
  return (
    <>
      {src !== "" && (
        <div className="ah-block-menu-where" title={source?.kind === "file" ? source.path : src}>
          {src}
        </div>
      )}
      {img !== null &&
        picture.shows(img) &&
        item("复制图片", ImageDown, () => {
          void copyPicture(img).then((ok) =>
            ok ? toast("已复制图片", "info") : toast("没能复制这张图片", "error"),
          );
        })}
      {source !== undefined &&
        item(source.kind === "web" ? "复制图片链接" : "复制图片路径", Link, () => {
          const text = source.kind === "web" ? source.url : source.path;
          void navigator.clipboard.writeText(text).then(
            () => toast(source.kind === "web" ? "已复制图片链接" : "已复制图片路径", "info"),
            () => toast("没能复制", "error"),
          );
        })}
      {source?.kind === "file" &&
        item("在 Finder 中显示", FolderOpen, () => window.agentherd.docs?.reveal(source.path))}
      {source !== undefined &&
        item(source.kind === "web" ? "在浏览器中打开" : "用默认应用打开", ExternalLink, () => {
          if (source.kind === "web") window.open(source.url, "_blank");
          else window.agentherd.docs?.open(source.path);
        })}
      <div className="ah-block-menu-line" />
    </>
  );
}

export function BlockMenu({ view, block, anchor, picture, onClose }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: anchor.left, top: anchor.bottom + 4 });

  // Under the handle; above it when there is no room below.
  useLayoutEffect(() => {
    const r = box.current?.getBoundingClientRect();
    if (r === undefined) return;
    const below = anchor.bottom + 4;
    const top =
      below + r.height > window.innerHeight - 8 ? Math.max(8, anchor.top - 4 - r.height) : below;
    setPlace({ left: Math.min(anchor.left, window.innerWidth - 8 - r.width), top });
  }, [anchor]);

  // A click elsewhere, a key, scrolling or leaving the window closes it. Esc, Enter or a letter
  // first puts the caret at the end of the block, so typing never replaces the picked block;
  // ⌘C / ⌘X, Delete and the arrows act on the picked block as usual.
  useEffect(() => {
    const outside = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    const release = () => {
      const sel = view.state.selection;
      if (sel instanceof NodeSelection && sel.from === block.pos) {
        const end = view.state.doc.resolve(block.pos + block.node.nodeSize - 1);
        view.dispatch(view.state.tr.setSelection(TextSelection.near(end, -1)));
      }
      view.focus();
    };
    const key = (e: KeyboardEvent) => {
      if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
      onClose();
      // 「Process」 / 229 is the key an input method (拼音) sends before it starts.
      const typing =
        e.key === "Enter" ||
        e.key === "Process" ||
        e.keyCode === 229 ||
        e.isComposing ||
        (e.key.length === 1 && !e.metaKey && !e.ctrlKey);
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
      }
      if (e.key === "Escape" || typing) release();
    };
    // Text that comes without a key (dictation, the emoji picker).
    const input = (e: InputEvent) => {
      if (!e.inputType.startsWith("insert")) return;
      onClose();
      release();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("beforeinput", input, true);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("beforeinput", input, true);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose, view, block]);

  const current = kindOf(view, block);
  const dom = view.nodeDOM(block.pos);
  const isPicture = PICTURES.has(block.node.type.name);
  // A picture inside a line of text is not a block: no copy of it below, no line under it.
  const inline = block.node.isInline;
  const codeToggle =
    dom instanceof HTMLElement
      ? dom.querySelector<HTMLButtonElement>(".preview-toggle-button")
      : null;

  // The block may have changed since the menu opened (an agent rewrote the file): then do nothing.
  const act = (f: () => void) => () => {
    onClose();
    if (view.isDestroyed || view.state.doc.nodeAt(block.pos) !== block.node) return;
    f();
  };

  const item = (label: string, Icon: LucideIcon, f: () => void, danger = false) => (
    <button
      type="button"
      role="menuitem"
      className={danger ? "ah-block-menu-item danger" : "ah-block-menu-item"}
      onClick={act(f)}
    >
      <Icon size={16} />
      {label}
    </button>
  );

  return createPortal(
    <div
      ref={box}
      className="ah-block-menu"
      role="menu"
      style={place}
      // Keep the editor's focus and selection while the menu is used.
      onMouseDown={(e) => e.preventDefault()}
    >
      {TURNABLE.has(block.node.type.name) && (
        <>
          <div className="ah-block-menu-kinds">
            {KINDS.map(({ kind, label, Icon }) => (
              <button
                key={kind}
                type="button"
                title={label}
                aria-label={label}
                className={kind === current ? "on" : undefined}
                onClick={act(() => {
                  if (kind !== current) turnInto(view, block, kind);
                  view.focus();
                })}
              >
                <Icon size={17} />
              </button>
            ))}
          </div>
          <div className="ah-block-menu-line" />
        </>
      )}
      {isPicture && pictureItems(block, dom, picture, item)}
      {codeToggle !== null &&
        item(codeToggle.textContent?.trim() || "改代码", Pencil, () => codeToggle.click())}
      {item("复制", Copy, () => copyBlock(view, block, false))}
      {item("剪切", Scissors, () => copyBlock(view, block, true))}
      {!inline && item("创建副本", CopyPlus, () => duplicateBlock(view, block))}
      {!inline && item("在下方插入一行", ArrowDownToLine, () => insertBelow(view, block))}
      <div className="ah-block-menu-line" />
      {item("删除", Trash2, () => deleteBlock(view, block), true)}
    </div>,
    document.body,
  );
}
