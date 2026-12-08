# 0108. Documents the owner reads: Markdown files in a folder, drawn on a 文档 page

Status: Accepted

Date: 2026-11-30

## Context

Tasks already write long results into files (an issue shortlist, a research summary, a
post-mortem), and the Herder names the path in one line. The owner then opens the file in an
editor, or never reads it. The owner asked for a place in AgentHerd to read them, like a Feishu
or AFFiNE document, and to keep them in order (folders, pins) without editing them by hand.

We looked at AFFiNE, Outline, Docmost, AppFlowy, 思源笔记, BlockNote, Plate, Milkdown, Novel,
Notesnook, Vditor and Trilium. The editors keep their own block formats; an agent would have to
write that format, and a broken block breaks the page. The owner's direction: the writers are
agents, so the format must be what agents write well (「coding 驱动」), and mermaid diagrams are
out (「太丑了」).

## Decision

1. **A document is a Markdown file in `~/.agentherd/docs`.** One article is `<folder>/<title>/index.md`
   with its pictures and HTML files beside it, or a loose `name.md`. Plain GFM: headings, lists,
   tables, task lists, code. A little YAML at the top: `title`, `summary` (the conclusion),
   `by`, `agent`, `created`, `tags`, `status: draft` while it is being written. No custom
   syntax (no `:::`, no Markdoc tags, no MDX). Rich parts are fenced blocks named by language:
   `html` (drawn in a sandboxed frame), `svg` (drawn as a picture) and `herd-ui`.
2. **The folder is a Git repository.** The host commits after every change the owner makes on
   the page and, three seconds after the folder goes quiet, whatever agents wrote. Nothing an
   agent writes is lost; the article shows how many versions it has. Without Git the page works
   and says changes are not kept as versions.
3. **Agents write, code checks.** Every new task is told where and how to write a document and to
   call `DOCS_CHECK` (a read-only tool on the MCP gateway) when done. It lists, with line numbers,
   a broken YAML, a missing title, missing pictures or linked files, an unclosed code block, an
   empty or broken `html`/`svg`/`herd-ui` block. The page shows the same list on top of an
   article that has problems. The Herder asks a task for a document when the owner wants
   something to read, and names its path in one line instead of pasting it.
4. **The 文档 page reads; it does not edit.** Left: the library (search with ⌘K, 置顶, folders
   with counts, new document, new folder, and a ⋯ menu to rename, move, pin, show in Finder and
   delete). Right: the article, AFFiNE-like: big title, a line of who and when, tags, a blue
   结论 box from `summary`, then the body. Markdown is drawn with react-markdown and remark-gfm;
   code is coloured by shiki, loaded the first time a code block is drawn and run with its
   JavaScript regex engine (the page allows no WebAssembly). Articles with three or more
   headings get a column of dashes on the right, one per heading; hovering shows the headings
   and a click scrolls there.
6. **When an agent finishes an article, the owner hears it.** Three seconds after agents stop
   writing, an article that is not a draft and was not finished before is told in the
   Herder's conversation without a model call: 「📄 文档写好了：「title」」, its conclusion, and
   the file as a herd-ui `file` item, so the pet shows an 打开 button and Feishu shows the path.
   Articles already there when the app starts, the owner's own, and renames or moves are not
   told. *Changed 2026-12-08:* see "a task's article is told on its report" below.
5. **Files beside an article are read by main, only inside the docs folder.** The page cannot
   read the disk; main serves pictures (png, jpeg, gif, webp, svg as data URLs, at most 10 MB)
   and HTML files (at most 2 MB) whose real path is inside `~/.agentherd/docs`, and opens or
   reveals only such paths. HTML runs in an `iframe` with `sandbox="allow-scripts"` and no same
   origin: it cannot reach the app, the host or the files. Pictures from the web are links, not
   drawn (the page loads nothing from the network).

## Alternatives

- **Embed an editor (BlockSuite, BlockNote, Plate).** Rich, but its own block format, many
  dependencies, and editing is not what the owner asked for. Rejected for now.
- **MDX or Markdoc.** Components in documents; MDX runs code, Markdoc needs tags agents get
  wrong. Rejected: fenced blocks carry the same with plain Markdown.
- **Store documents in herd.db.** Agents already write files; a folder works with any editor and
  with Git. Rejected.
- **Feishu docs as the source.** Needs the owner's Feishu, and a network round trip to read.
  Rejected; a later export can publish a document there.
- **Mermaid for diagrams.** Rejected by the owner; agents draw SVG or HTML.

## Consequences

- Documents live outside herd.db and survive a reinstall; the owner can open them in any editor.
- Git becomes a soft dependency of this page.
- Diagrams are only as good as the SVG or HTML the agent writes. A shared diagram style is a
  later decision.
- Editing in the page, comments and select-to-ask are not part of this version.

## Tests

`packages/host/test/docs.test.ts` (front matter, problems with line numbers, folders, pins,
rename, move, delete, commits, `DOCS_CHECK` only inside the folder, telling a finished article
once), `packages/core/test/e2e/tell.e2e.test.ts` (the line reaches the owner and the Herder's lines),
`apps/desktop/test/docs.test.ts` (library tree, link targets, times, main reads only inside the
folder). The owner's edits are committed once, after they stop (`packages/host/test/docs.test.ts`).
`apps/desktop/test/doc-blocks.test.ts` covers the block menu: turning blocks into other kinds,
lists joining and changing kind, duplicate, insert below, delete.

## Changed 2026-11-30: the owner edits in place

The owner asked to edit articles on the page (「这个怎么我们也没办法编辑啊」) and chose editing in
place over a source view. 「编辑」 turns the reader into a Milkdown (Crepe, MIT) editor dressed like
the reader; the title and conclusion are fields of their own. Saving writes the body back as
Markdown, keeps the rest of the YAML and commits 「编辑「title」」. A save is refused when the file
changed after editing began (an agent wrote meanwhile), so nothing it wrote is lost. ⌘S saves,
Esc or 取消 discards after asking. A new article opens in the editor.

The first editor looked just like the reader, and the owner said editing did not feel like
editing (「这里编辑手感都不变的啊。。。，正常编辑器不都是会变化的」). While editing, the article sits
on a raised sheet, the block under the mouse is lit, the caret and selection are in the accent
colour, the selection toolbar and block handles are drawn in full colour, and the top bar shows
「编辑中」, or 「编辑中 · 有改动没保存」 once something changed.

The two icons for new articles and folders beside the 文档 heading looked out of place
(「为什么要放在这，感觉很奇怪」); there is one 「新建」 button under the search instead, and a folder
row shows a 「+」 for a new article inside it.

## Changed 2026-11-30 (later): one page that is always editable, like Feishu docs

The owner still found the page poor (「现在的文档做的非常垃圾」): editing felt wrong and the page
looked rough. Asked what to aim for, the owner chose Feishu docs. Feishu has no reader and no
edit mode, so the page has neither any more:

- **One page.** An article opens straight in the Crepe editor; there is no 「编辑」 button, no
  raised sheet and no 保存 button. The title, the conclusion and the body are edited where they
  are read. Old `DocReader` and `DocEditor` are one `DocArticle`; react-markdown, remark-gfm and
  shiki are no longer used.
- **Saves as the owner types.** 0.7 s after the last key, on ⌘S, on leaving the article and when
  the window loses focus. The top bar says 编辑中… / 保存中… / 已保存. Opening an article never
  writes it. An empty title is not saved; the body still is, under the old title.
- **Edits are one commit, not one per save.** The host writes each save at once but commits
  「编辑「title」」 30 seconds after the owner's last save (`DOCS_EDIT_COMMIT_MS`), when another
  article is saved or changed, and when the app stops. The version count stays readable.
- **An agent's write still wins nothing by accident.** Every save carries the file's stamp. If the
  file changed on disk and the page has nothing unsaved, the page shows the new text. If it has
  unsaved typing, saving stops and a bar offers 「复制我这版」 and 「看新的」.
- **Looks like a document, not a card.** A white page, a 48 px top bar with the path, the save
  state and small icon buttons (置顶, 在 Finder 中显示, 复制 Markdown), a left library that folds
  away, a 820 px column, quiet block handles in the gutter, a slim selection toolbar and a compact
  「/」 menu in the app's popover style, tables with auto column widths, to-dos that strike through
  when done, inline code in ink on a grey chip instead of red.
- **Rich blocks keep working inside the editor.** Code blocks are coloured by CodeMirror (Crepe's
  own, no WebAssembly). `html` blocks show their sandboxed frame, `svg` blocks their picture, with
  「改代码」 to open the source. Crepe cleans preview HTML, which drops frames, so the preview is a
  marker and the page puts the frame into it. Code colours and frames are drawn again when the
  theme changes. Pictures beside the article are read by main as before; a missing picture or one
  from the web is a grey card that says so (the page still loads nothing from the network).
- **Outline.** Three or more headings give the dashes on the right; a wide window shows the
  headings as a list on the left.

The owner then said it still did not feel like an editor: something kept blinking, the pointer
never changed and the gaps were too big (「这根本不是一个合格的编辑器」, 「你不能完全抄袭一下飞书么」).
The causes, and what changed:

- The app sets `cursor: default` on `body`, so the text showed an arrow. The body, title and
  conclusion now show the text cursor, links a hand, block handles a grab hand.
- Crepe draws its own caret (a virtual cursor) that turns into a blinking bracket beside inline
  code. It is off; the page uses the system caret in the text colour, as Feishu does.
- Crepe's block handle slid between blocks for 0.2 s and hid while the pointer was in the margin
  between two blocks. Blocks are now spaced with padding (so the pointer is always over a block);
  the handle has no transition, sits 6 px left of the block on its first line, and shows only the
  drag dots. The 「+」 shows on an empty line only.
- Spacing follows Feishu: 16 px text on 26 px lines, 8 px between blocks, headings 28/24/20 px
  with 20/16/12 px above.
- Crepe reports an update right after it draws an article, with the same text. That no longer
  counts as an edit, so opening an article does not flash a save state. While typing the state
  reads 保存中…, then 已保存.
- An `html` frame drawn again (after an edit next to it) starts at the height it last told, so the
  page does not jump.
- Bullets and list numbers are Feishu's blue (#3370ff light, #4c88ff dark). Bold words stay in
  the text colour (the owner tried a blue tint and chose black).
- An `svg` or `html` block shown as its drawing has no grey block around it and nothing over it
  on hover (the owner found tools popping up over a picture odd). Its code opens from the block
  menu (「改代码」) or a double click on an `svg` picture; then the usual code tools show.
- Table words and headers stay whole (no 「Is / su / e」); only long inline code breaks anywhere,
  and a table too wide for the column scrolls sideways.
- The block handle is a 24 px button with 22 px dots, centred on the block's first line (the dots
  sat 2 px high and were small). Code blocks and `html` frames keep pointer events to themselves,
  so the page passes the pointer on (a frame posts where the pointer is) and the handle comes to
  them too.
- A click on the handle opens a block menu, as in Feishu: a row that turns the block into 正文,
  标题 1–3, a bulleted, numbered or to-do list, a quote or a code block (keeping its text), then
  复制, 剪切, 创建副本, 在下方插入一行 and 删除, and 「改代码」 for a drawing. Each is an editor
  transaction, so it saves like typing and ⌘Z undoes it. In a list, bullets versus numbers change
  the whole list (it is one Markdown list) and a to-do box changes only the item; a block turned
  into a list next to a list of the same kind joins it. While the menu is open the block is
  picked; a key that types first puts the caret at the end of the block, so typing never
  replaces it.

## Changed 2026-12-08: a task's article is told on its report

A task wrote an article and the pet showed it twice: 「📄 文档写好了」 from the docs watcher, then
the task's report, which named the same file. The owner: 「合并成一条。如果文档是一个还在跑的任务写的，
先不发「文档写好了」，等这个任务的报告出来时，在代码里把这个文件附到报告卡片上。没有任务对应的文档照旧马上通知。」

- While a task may still report (it is starting, in a turn, waiting on an approval, or its report
  is being written: `Herd.busy()`), a finished article is held, not told (`packages/host/src/doc-hold.ts`).
- When a report goes to the owner, the host looks for finished articles whose path the agent's
  reply or the report names (`~/` allowed) and the report gets one herd-ui `file` item per
  article (`withFiles` in `packages/core/src/report.ts`), so the pet shows 打开 and Feishu the
  path. Those articles count as told.
- Held articles no report named are told as before once no task is busy at two looks in a row
  (1.5 s apart), so the gap between a turn's end and its report does not count as idle.
- Articles written while no task runs are told at once, as before.
- The pet draws a report's body like a Herder reply (`ReplyBody`), so the item is a button, not
  raw JSON (ADR 0072).

Tests: `packages/core/test/e2e/report-files.e2e.test.ts`, `packages/core/test/report.test.ts`,
`packages/host/test/docs.test.ts`, `packages/host/test/doc-hold.test.ts`.

## Changed 2026-12-08: 打开 in the pet opens the article in AgentHerd

Clicking 打开 on 「📄 文档写好了」 in the pet opened the article in the Mac's default Markdown app
(Obsidian on the owner's Mac). The owner wanted the app's own page instead
(「这里打开文档，打开obsidian了，应该打开我们自己的应用啊」). When the pet's 打开 names a file whose
real path is an article in `~/.agentherd/docs` (`<folder>/<title>/index.md` or a loose
`name.md`, as the library lists them), main shows the main window on the 文档 page with that
article selected (`app:open-doc` with the article's id; the page keeps the id until it shows).
Any other file opens in its app or shows in Finder as before (ADR 0073). Tested in
`apps/desktop/test/docs.test.ts` (which files are articles, and their ids).

## Changed 2026-12-08: a picture can be copied and shows its address

The owner could not copy a picture in an article and could not see where it was
(「这个图片无法复制，也看不到链接」). The main window has no right-click menu, and the block menu
had nothing for pictures.

- A right-click on a picture (on its own line or inside text) opens the block menu at the
  pointer, with the picture picked. The ⋮⋮ handle of a picture opens the same menu.
- A picture's menu starts with its address as the Markdown writes it (the full path on hover),
  then 「复制图片」, 「复制图片路径」 (the full path of the file beside the article) or
  「复制图片链接」 (a web address), 「在 Finder 中显示」 and 「用默认应用打开」 (「在浏览器中打开」 for a web
  address). The block items follow; a picture inside text has no 创建副本 or 在下方插入一行.
- 复制图片 puts a PNG on the clipboard, drawn from the picture on the page, so it pastes into a
  chat or another document as a picture. It is offered only when the picture itself shows, not
  the grey card for a missing or web picture.

Tested in `apps/desktop/test/doc-blocks.test.ts` (which picture a right-click lands on) and
`apps/desktop/test/docs.test.ts` (which address a picture's menu offers).

## Changed 2026-12-08: the article does not say who wrote it

The line under an article's title began with `by` and `agent` from its YAML, so an article read
「<the owner's name> Claude 写于 …」. Both were guesses: a task was told to fill `by` with "who asked or who
wrote" and the Feishu note gave the owner's name, and the agent named a model that did not write
it (the article was written by Pi on deepseek-flash). The owner asked why the name was there and
found the line unneeded (「我觉得完全没必要」).

- The line under the title shows only when the article was written and changed, its reading
  time and its versions.
- Tasks are no longer asked for `by` and `agent`. Old articles keep them; the page ignores them.
  An article the owner makes on the page still gets `by: 你`, so it is not told as an agent's.

## Changed 2026-12-08: the line under the title only says when it changed

With the writer gone the line still read 「写于 … 更新于 … 约 20 分钟读完 6 个版本」. The owner
wanted only the last change (「就写最新更新时间不就好了」) and could not tell what the version count
meant (「六个版本又是啥意思」): it counted the Git commits of the file, and the page has no way to
show them.

- The line shows 「更新于 …」 (the file's last change), the 还在写 mark of a draft and the tags.
  It no longer shows the written time, the reading time or the number of versions.
- Tasks are no longer asked for `created`. The folder is still a Git repository and every change
  is still a commit; this replaces "the article shows how many versions it has" in decision 2.

