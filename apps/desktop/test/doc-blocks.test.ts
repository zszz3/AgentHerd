import { type Node as PmNode, Schema } from "@milkdown/kit/prose/model";
import { EditorState, type Transaction } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { describe, expect, it } from "vitest";
import {
  type Block,
  deleteBlock,
  duplicateBlock,
  insertBelow,
  kindOf,
  pictureAt,
  turnInto,
} from "../src/renderer/src/doc-blocks";

// The node names and attributes Crepe's commonmark + GFM schema uses for these blocks.
const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    heading: { group: "block", content: "inline*", attrs: { level: { default: 1 } } },
    blockquote: { group: "block", content: "block+" },
    code_block: { group: "block", content: "text*", marks: "", code: true },
    bullet_list: { group: "block", content: "list_item+" },
    ordered_list: { group: "block", content: "list_item+", attrs: { order: { default: 1 } } },
    list_item: { content: "paragraph block*", attrs: { checked: { default: null } } },
    "image-block": { group: "block", atom: true, attrs: { src: { default: "" } } },
    image: { group: "inline", inline: true, atom: true, attrs: { src: { default: "" } } },
    text: { group: "inline" },
  },
});
const n = schema.nodes;
const p = (text: string) => n.paragraph.create(null, text ? schema.text(text) : null);
const item = (text: string, checked: boolean | null = null) =>
  n.list_item.create({ checked }, p(text));

/** Just enough of an EditorView for the block commands: state, dispatch, focus. */
function viewOf(...blocks: PmNode[]): EditorView {
  const view = {
    state: EditorState.create({ doc: n.doc.create(null, blocks) }),
    dispatch: (tr: Transaction) => {
      view.state = view.state.apply(tr);
    },
    focus: () => {},
  };
  return view as unknown as EditorView;
}

/** The top-level block at `index`. */
function top(view: EditorView, index: number): Block {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += view.state.doc.child(i).nodeSize;
  return { pos, node: view.state.doc.child(index) };
}

/** The list item at `index` inside the top-level list at `list`. */
function itemOf(view: EditorView, list: number, index: number): Block {
  const outer = top(view, list);
  let pos = outer.pos + 1;
  for (let i = 0; i < index; i++) pos += outer.node.child(i).nodeSize;
  return { pos, node: outer.node.child(index) };
}

/** The document as `type:text` lines, one per top-level block, list items in brackets. */
function shape(view: EditorView): string[] {
  const out: string[] = [];
  view.state.doc.forEach((node) => {
    if (node.type === n.bullet_list || node.type === n.ordered_list) {
      const items: string[] = [];
      node.forEach((li) => {
        const box = li.attrs.checked === null ? "" : li.attrs.checked ? "[x]" : "[ ]";
        items.push(`${box}${li.textContent}`);
      });
      out.push(`${node.type.name}:${items.join("|")}`);
    } else if (node.type === n.heading) out.push(`h${node.attrs.level}:${node.textContent}`);
    else out.push(`${node.type.name}:${node.textContent}`);
  });
  return out;
}

describe("block menu commands", () => {
  it("names the kind of each block", () => {
    const view = viewOf(
      p("a"),
      n.heading.create({ level: 2 }, schema.text("b")),
      n.ordered_list.create(null, [item("c"), item("d", true)]),
    );
    expect(kindOf(view, top(view, 0))).toBe("text");
    expect(kindOf(view, top(view, 1))).toBe("h2");
    expect(kindOf(view, itemOf(view, 2, 0))).toBe("ordered");
    expect(kindOf(view, itemOf(view, 2, 1))).toBe("task");
  });

  it("turns text into a heading, a quote and code, keeping the words", () => {
    const view = viewOf(p("one"), p("two"), p("three"));
    turnInto(view, top(view, 0), "h2");
    turnInto(view, top(view, 1), "quote");
    turnInto(view, top(view, 2), "code");
    expect(shape(view)).toEqual(["h2:one", "blockquote:two", "code_block:three"]);
  });

  it("takes a heading out of a quote", () => {
    const view = viewOf(n.blockquote.create(null, p("quoted")));
    turnInto(view, top(view, 0), "h1");
    expect(shape(view)).toEqual(["h1:quoted"]);
  });

  it("joins a new to-do to the to-do list above it", () => {
    const view = viewOf(
      n.bullet_list.create(null, [item("first", false)]),
      n.heading.create({ level: 3 }, schema.text("second")),
    );
    turnInto(view, top(view, 1), "task");
    expect(shape(view)).toEqual(["bullet_list:[ ]first|[ ]second"]);
  });

  it("changes the whole list to numbers, but a check box only on its item", () => {
    const view = viewOf(n.bullet_list.create(null, [item("a"), item("b")]));
    turnInto(view, itemOf(view, 0, 1), "ordered");
    expect(shape(view)).toEqual(["ordered_list:a|b"]);
    turnInto(view, itemOf(view, 0, 0), "task");
    expect(shape(view)).toEqual(["ordered_list:[ ]a|b"]);
    turnInto(view, itemOf(view, 0, 0), "bullet");
    expect(shape(view)).toEqual(["bullet_list:a|b"]);
  });

  it("lifts a list item out of its list when it turns into text", () => {
    const view = viewOf(n.bullet_list.create(null, [item("a"), item("b")]));
    turnInto(view, itemOf(view, 0, 1), "text");
    expect(shape(view)).toEqual(["bullet_list:a", "paragraph:b"]);
  });

  it("duplicates, inserts a line below and deletes a block", () => {
    const view = viewOf(p("keep"), n.bullet_list.create(null, [item("todo", true)]));
    duplicateBlock(view, top(view, 0));
    expect(shape(view)).toEqual(["paragraph:keep", "paragraph:keep", "bullet_list:[x]todo"]);
    insertBelow(view, itemOf(view, 2, 0));
    expect(shape(view)).toEqual(["paragraph:keep", "paragraph:keep", "bullet_list:[x]todo|[ ]"]);
    expect(view.state.selection.$from.parent.type).toBe(n.paragraph);
    expect(view.state.selection.$from.node(-1).type).toBe(n.list_item);
    deleteBlock(view, top(view, 1));
    expect(shape(view)).toEqual(["paragraph:keep", "bullet_list:[x]todo|[ ]"]);
  });
});

describe("the picture menu (ADR 0108)", () => {
  it("finds the picture a right-click lands on, on its own line or inside text", () => {
    const pic = n["image-block"].create({ src: "./images/a.png" });
    const line = n.paragraph.create(null, [
      schema.text("see "),
      n.image.create({ src: "./images/b.png" }),
    ]);
    const doc = n.doc.create(null, [p("intro"), pic, line]);
    const at = p("intro").nodeSize;
    expect(pictureAt(doc, at)).toEqual({ pos: at, node: pic });
    // ProseMirror may name the position just inside the picture.
    expect(pictureAt(doc, at + 1)?.pos).toBe(at);
    const inline = at + pic.nodeSize + 1 + "see ".length;
    expect(pictureAt(doc, inline)?.node.attrs.src).toBe("./images/b.png");
    // Text is not a picture.
    expect(pictureAt(doc, 1)).toBeUndefined();
    expect(pictureAt(doc, doc.content.size)).toBeUndefined();
  });
});
