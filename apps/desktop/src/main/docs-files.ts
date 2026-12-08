/**
 * Files beside an article in the docs folder (ADR 0108). The 文档 page shows them, but its page
 * cannot read the disk; main reads them here, and only inside the docs folder.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PICTURE_MAX_BYTES, pictureMime } from "./open-file.ts";

/** An HTML file drawn in a document is at most this big. */
export const DOC_HTML_MAX_BYTES = 2 * 1024 * 1024;

/** An article that is a folder keeps its text here (the host's `DOC_INDEX`). */
const DOC_INDEX = "index.md";

/**
 * The id the 文档 page knows an article by, from a file inside the docs folder (ADR 0108):
 * `<folder>/<title>` for `<folder>/<title>/index.md`, the path itself for a loose `name.md`.
 * Undefined when the library does not list that file: not Markdown, hidden, the folder's own
 * `index.md`, or a file inside an article's folder (the library stops at an article).
 * @param path a real path inside `root`
 * @param root the docs folder's real path
 * @param hasIndex whether a folder holds an `index.md`
 */
export function docIdOf(
  path: string,
  root: string,
  hasIndex: (dir: string) => boolean,
): string | undefined {
  const rel = relative(root, path);
  if (rel === "" || isAbsolute(rel)) return undefined;
  const parts = rel.split(sep);
  // Hidden names are not in the library, and ".." is outside it.
  if (parts.some((p) => p === "" || p.startsWith("."))) return undefined;
  const name = parts[parts.length - 1] ?? "";
  if (extname(name).toLowerCase() !== ".md") return undefined;
  const article = name === DOC_INDEX ? parts.slice(0, -1) : parts;
  if (article.length === 0) return undefined;
  for (let i = 1; i < article.length; i++) {
    if (hasIndex(join(root, ...article.slice(0, i)))) return undefined;
  }
  return article.join("/");
}

/** The article id of a file the pet names, when it is an article in the docs folder. */
export function docArticle(raw: unknown, root: string): string | undefined {
  const path = insideDocs(raw, root);
  if (path === undefined || sizeOf(path) === undefined) return undefined;
  try {
    return docIdOf(path, realpathSync(root), (dir) => existsSync(join(dir, DOC_INDEX)));
  } catch {
    return undefined;
  }
}

/** The real path of `raw` when it is inside `root`, else undefined. Links out of it are refused. */
export function insideDocs(raw: unknown, root: string): string | undefined {
  if (typeof raw !== "string" || raw === "" || !isAbsolute(raw)) return undefined;
  try {
    const top = realpathSync(root);
    const path = realpathSync(resolve(raw));
    return path === top || path.startsWith(`${top}${sep}`) ? path : undefined;
  } catch {
    return undefined;
  }
}

function sizeOf(path: string): number | undefined {
  try {
    const s = statSync(path);
    return s.isFile() ? s.size : undefined;
  } catch {
    return undefined;
  }
}

/** A picture inside the docs folder as a data URL: png, jpeg, gif, webp or svg. */
export function docPicture(raw: unknown, root: string): string | undefined {
  const path = insideDocs(raw, root);
  if (path === undefined) return undefined;
  const size = sizeOf(path);
  if (size === undefined || size === 0 || size > PICTURE_MAX_BYTES) return undefined;
  const data = readFileSync(path);
  if (extname(path).toLowerCase() === ".svg") {
    const text = data.toString("utf8");
    if (!/<svg[\s>]/i.test(text)) return undefined;
    // An <img> never runs what an SVG carries, so this is safe to draw.
    return `data:image/svg+xml;base64,${data.toString("base64")}`;
  }
  const mime = pictureMime(data);
  return mime === undefined ? undefined : `data:${mime};base64,${data.toString("base64")}`;
}

/** An HTML file inside the docs folder, as text for a sandboxed frame. */
export function docHtml(raw: unknown, root: string): string | undefined {
  const path = insideDocs(raw, root);
  if (path === undefined || !/\.html?$/i.test(path)) return undefined;
  const size = sizeOf(path);
  if (size === undefined || size > DOC_HTML_MAX_BYTES) return undefined;
  return readFileSync(path, "utf8");
}
