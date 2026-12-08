// What the block menu of the 文档 page does to a block (ADR 0108): turn it into another kind,
// copy, cut, duplicate, insert a line below, delete. Each is a ProseMirror transaction, so the
// page saves it like typing and ⌘Z undoes it. The menu itself is components/DocBlockMenu.tsx.

import { lift, setBlockType, wrapIn } from "@milkdown/kit/prose/commands";
import type { Node as PmNode } from "@milkdown/kit/prose/model";
import { liftListItem, wrapInList } from "@milkdown/kit/prose/schema-list";
import { type Command, NodeSelection, TextSelection } from "@milkdown/kit/prose/state";
import { canJoin } from "@milkdown/kit/prose/transform";
import type { EditorView } from "@milkdown/kit/prose/view";

/** The block a handle stands for: the position just before its node, and the node. */
export type Block = { pos: number; node: PmNode };

export type BlockKind =
  | "text"
  | "h1"
  | "h2"
  | "h3"
  | "bullet"
  | "ordered"
  | "task"
  | "quote"
  | "code";

/** Blocks that hold text, so they can turn into another kind. */
export const TURNABLE = new Set(["paragraph", "heading", "blockquote", "code_block", "list_item"]);

/** Crepe's picture nodes: a picture on its own line, and one inside a line of text. */
export const PICTURES = new Set(["image-block", "image"]);

/**
 * The picture whose drawing starts at `pos` (what `posAtDOM` gives for it), as a block the menu
 * can act on. ProseMirror may give the position inside the node, so the one before counts too.
 */
export function pictureAt(doc: PmNode, pos: number): Block | undefined {
  for (const at of [pos, pos - 1]) {
    if (at < 0 || at >= doc.content.size) continue;
    const node = doc.nodeAt(at);
    if (node !== null && PICTURES.has(node.type.name)) return { pos: at, node };
  }
  return undefined;
}

/**
 * Puts a picture on the clipboard as PNG, from the <img> that draws it, so it pastes into a chat
 * or another document as a picture. Pictures are drawn from data URLs, so the canvas is never
 * tainted. False when the picture has no size yet or the clipboard refused it.
 */
export async function copyPicture(img: HTMLImageElement): Promise<boolean> {
  try {
    await img.decode();
  } catch {
    // A picture that cannot be decoded has no size: it is caught below.
  }
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (width === 0 || height === 0) return false;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(img, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (blob === null) return false;
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}

export function kindOf(view: EditorView, block: Block): BlockKind | undefined {
  const { node } = block;
  switch (node.type.name) {
    case "paragraph":
      return "text";
    case "heading":
      return (["h1", "h2", "h3"] as const)[Number(node.attrs.level) - 1];
    case "blockquote":
      return "quote";
    case "code_block":
      return "code";
    case "list_item": {
      if (node.attrs.checked !== null && node.attrs.checked !== undefined) return "task";
      const list = view.state.doc.resolve(block.pos).parent;
      return list.type.name === "ordered_list" ? "ordered" : "bullet";
    }
    default:
      return undefined;
  }
}

const run = (view: EditorView, command: Command): boolean =>
  command(view.state, view.dispatch, view);

/** Depth of the nearest node named `name` around the selection, if any. */
function around(view: EditorView, name: string): number | undefined {
  const { $from } = view.state.selection;
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.name === name) return d;
  return undefined;
}

/**
 * Selects the block's text so commands act on it: a text block itself, a list item's own line
 * (not the items under it), every line of a quote.
 */
function selectText(view: EditorView, block: Block): boolean {
  const { node, pos } = block;
  let from = -1;
  let to = -1;
  if (node.isTextblock) {
    from = pos + 1;
    to = pos + node.nodeSize - 1;
  } else {
    const onlyFirst = node.type.name === "list_item";
    node.descendants((child, offset) => {
      if (onlyFirst && from >= 0) return false;
      if (!child.isTextblock) return true;
      const start = pos + 1 + offset + 1;
      if (from < 0) from = start;
      to = start + child.content.size;
      return false;
    });
  }
  if (from < 0) return false;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  return true;
}

/** A list made next to a list of the same kind joins it, so the Markdown stays one list. */
function joinNeighbours(view: EditorView): void {
  const item = around(view, "list_item");
  if (item === undefined) return;
  const { $from } = view.state.selection;
  const listPos = $from.before(item - 1);
  const list = $from.node(item - 1);
  const tr = view.state.tr;
  const after = listPos + list.nodeSize;
  if (tr.doc.resolve(after).nodeAfter?.type === list.type && canJoin(tr.doc, after)) tr.join(after);
  if (tr.doc.resolve(listPos).nodeBefore?.type === list.type && canJoin(tr.doc, listPos))
    tr.join(listPos);
  if (tr.docChanged) view.dispatch(tr);
}

/** Turns the block into another kind, keeping its text. */
export function turnInto(view: EditorView, block: Block, kind: BlockKind): void {
  const nodes = view.state.schema.nodes;
  if (!selectText(view, block)) return;
  const toList = kind === "bullet" || kind === "ordered" || kind === "task";

  // Already in a list: an item turns into another list kind in place. Bullets and numbers are
  // the list's kind, so they change the whole list; a check box is the item's own.
  const item = around(view, "list_item");
  if (toList && item !== undefined) {
    const { $from } = view.state.selection;
    const tr = view.state.tr;
    const want = kind === "ordered" ? nodes.ordered_list : nodes.bullet_list;
    if (kind !== "task" && $from.node(item - 1).type !== want)
      tr.setNodeMarkup($from.before(item - 1), want);
    tr.setNodeAttribute($from.before(item), "checked", kind === "task" ? false : null);
    view.dispatch(tr);
    return;
  }

  // Out of lists, and out of quotes unless it becomes one.
  for (let i = 0; i < 8 && around(view, "list_item") !== undefined; i++)
    if (nodes.list_item === undefined || !run(view, liftListItem(nodes.list_item))) break;
  if (kind !== "quote")
    for (let i = 0; i < 8 && around(view, "blockquote") !== undefined; i++)
      if (!run(view, lift)) break;

  switch (kind) {
    case "text":
      if (nodes.paragraph) run(view, setBlockType(nodes.paragraph));
      return;
    case "h1":
    case "h2":
    case "h3":
      if (nodes.heading) run(view, setBlockType(nodes.heading, { level: Number(kind[1]) }));
      return;
    case "code":
      if (nodes.code_block) run(view, setBlockType(nodes.code_block));
      return;
    case "quote":
      if (around(view, "blockquote") === undefined && nodes.blockquote)
        run(view, wrapIn(nodes.blockquote));
      return;
    default: {
      const list = kind === "ordered" ? nodes.ordered_list : nodes.bullet_list;
      if (list === undefined || nodes.paragraph === undefined) return;
      // A list item starts with a paragraph, so a heading or code becomes text first.
      run(view, setBlockType(nodes.paragraph));
      if (!run(view, wrapInList(list))) return;
      const at = around(view, "list_item");
      if (kind === "task" && at !== undefined)
        view.dispatch(
          view.state.tr.setNodeAttribute(view.state.selection.$from.before(at), "checked", false),
        );
      joinNeighbours(view);
    }
  }
}

/** Copies or cuts the block through ProseMirror, so it pastes back as the same block. */
export function copyBlock(view: EditorView, block: Block, cut: boolean): void {
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, block.pos)));
  view.focus();
  if (document.execCommand(cut ? "cut" : "copy")) return;
  void navigator.clipboard.writeText(block.node.textContent);
  if (cut) view.dispatch(view.state.tr.deleteRange(block.pos, block.pos + block.node.nodeSize));
}

/**
 * Puts a node after the block and the caret into it, in one transaction: Crepe's list items put
 * back the selection they saw when they were drawn, so a caret moved later would jump back.
 */
function insertAfter(view: EditorView, block: Block, node: PmNode): void {
  const end = block.pos + block.node.nodeSize;
  const tr = view.state.tr.insert(end, node);
  view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(end + 1))).scrollIntoView());
  view.focus();
}

export function duplicateBlock(view: EditorView, block: Block): void {
  insertAfter(view, block, block.node.copy(block.node.content));
}

/** A new empty line under the block: a new item in a list, a paragraph elsewhere. */
export function insertBelow(view: EditorView, block: Block): void {
  const { list_item: item, paragraph } = view.state.schema.nodes;
  const { node } = block;
  const fresh =
    node.type === item
      ? item.createAndFill({ ...node.attrs, checked: node.attrs.checked === null ? null : false })
      : paragraph?.create();
  if (fresh !== null && fresh !== undefined) insertAfter(view, block, fresh);
}

export function deleteBlock(view: EditorView, block: Block): void {
  view.dispatch(view.state.tr.deleteRange(block.pos, block.pos + block.node.nodeSize));
  view.focus();
}
