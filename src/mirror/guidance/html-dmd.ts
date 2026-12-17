import type { AnyNode, Element } from "domhandler";
import { escapeInline, escapeLineStart } from "@/src/files/convert/text";
import { normalizeDmd } from "@/src/files/dmd/normalize";
import { DMD_LIMITS } from "@/src/files/dmd/types";
import { loadHtml } from "@/src/sources/shared/html";

/**
 * An HTML fragment (a page body, a CMS field, one topic of the EUIPO
 * Guidelines) as DMD, the format of Vlastní zdroje: headings as `#` lines,
 * paragraphs, list items one per line, tables as `| a | b |` rows, quotes
 * as `> ` lines. Unpaged. Pictures, scripts and form controls are left out;
 * a link keeps its text only. Pure — unit-tested.
 */

export const HTML_CONVERTER = "html@1";

export interface HtmlDmdOptions {
  /** Added to every heading level (an <h1> with shift 1 becomes `##`); levels stay within 1–6. */
  headingShift?: number;
  /** CSS selectors removed before reading (navigation, share buttons). */
  drop?: string[];
}

const SKIP = new Set(["script", "style", "noscript", "svg", "img", "picture", "figure", "video", "audio", "iframe", "button", "form", "input", "select", "textarea", "nav", "template", "head"]);
const HEADING = /^h([1-6])$/;
const BLOCK = new Set([
  "p", "div", "section", "article", "main", "header", "footer", "aside", "ul", "ol", "li", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr",
  "blockquote", "pre", "details", "summary", "figcaption", "address", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "body", "html",
]);

function isElement(node: AnyNode): node is Element {
  return node.type === "tag";
}

function collapse(text: string): string {
  return text.replace(/[\s ]+/g, " ").trim();
}

/**
 * Inline text of a node. A line break is what the page shows as one: <br>, or a line of <pre>. A line break of
 * the HTML source is a space, as in the browser. Block children are read by the caller.
 */
function inlineText(node: AnyNode, pre = false): string {
  if (node.type === "text") return pre ? node.data : node.data.replace(/\s+/g, " ");
  if (!isElement(node)) return "";
  const name = node.name.toLowerCase();
  if (SKIP.has(name)) return "";
  if (name === "br") return "\n";
  return node.children.map((child) => inlineText(child, pre || name === "pre")).join("");
}

/** Lines of inline text: whitespace collapsed, empty lines dropped, markup-like starts escaped. */
function textLines(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => collapse(line))
    .filter((line) => line.length > 0)
    .map((line) => escapeLineStart(escapeInline(line)));
}

function hasBlockChild(el: Element): boolean {
  return el.children.some((child) => isElement(child) && (BLOCK.has(child.name.toLowerCase()) || hasBlockChild(child)));
}

class Emitter {
  readonly blocks: string[] = [];

  constructor(private readonly shift: number) {}

  push(lines: string[]): void {
    if (lines.length > 0) this.blocks.push(lines.join("\n"));
  }

  heading(level: number, el: Element): void {
    const text = collapse(inlineText(el));
    if (!text) return;
    // A heading is one line of at most maxHeadingChars; a longer one is a paragraph.
    if (text.length > DMD_LIMITS.maxHeadingChars) return this.push(textLines(text));
    const depth = Math.min(6, Math.max(1, level + this.shift));
    this.blocks.push(`${"#".repeat(depth)} ${escapeInline(text)}`);
  }

  list(el: Element, depth: number): string[] {
    const ordered = el.name.toLowerCase() === "ol";
    const start = Number(el.attribs.start ?? "1");
    let n = Number.isFinite(start) ? start : 1;
    const lines: string[] = [];
    for (const child of el.children) {
      if (!isElement(child) || child.name.toLowerCase() !== "li") continue;
      const marker = `${"– ".repeat(depth)}${ordered ? `${n++}.` : "–"} `;
      const own: string[] = [];
      const nested: string[] = [];
      for (const part of child.children) {
        if (isElement(part) && (part.name.toLowerCase() === "ul" || part.name.toLowerCase() === "ol")) nested.push(...this.list(part, depth + 1));
        else own.push(inlineText(part));
      }
      const text = textLines(own.join("")).join(" ");
      if (text) lines.push(escapeLineStart(`${marker}${text}`));
      lines.push(...nested);
    }
    return lines;
  }

  table(el: Element): string[] {
    const rows: string[] = [];
    const visit = (node: Element): void => {
      for (const child of node.children) {
        if (!isElement(child)) continue;
        const name = child.name.toLowerCase();
        if (name === "tr") {
          const cells = child.children
            .filter((c): c is Element => isElement(c) && (c.name.toLowerCase() === "td" || c.name.toLowerCase() === "th"))
            .map((c) => escapeInline(collapse(inlineText(c).replace(/\n/g, " "))).replace(/\|/g, "\\|"));
          if (cells.some((c) => c.length > 0)) rows.push(`| ${cells.join(" | ")} |`);
        } else if (name !== "table") visit(child);
      }
    };
    visit(el);
    return rows;
  }

  walk(nodes: AnyNode[]): void {
    let run: string[] = [];
    const flush = () => {
      this.push(textLines(run.join("")));
      run = [];
    };
    for (const node of nodes) {
      if (node.type === "text") {
        run.push(node.data);
        continue;
      }
      if (!isElement(node)) continue;
      const name = node.name.toLowerCase();
      if (SKIP.has(name)) continue;
      const heading = HEADING.exec(name);
      if (heading) {
        flush();
        this.heading(Number(heading[1]), node);
      } else if (name === "ul" || name === "ol") {
        flush();
        this.push(this.list(node, 0));
      } else if (name === "table") {
        flush();
        this.push(this.table(node));
      } else if (name === "blockquote") {
        flush();
        const inner = new Emitter(this.shift);
        inner.walk(node.children);
        for (const block of inner.blocks) this.blocks.push(block.split("\n").map((line) => `> ${line.replace(/^\\(?=[#>|])/, "")}`).join("\n"));
      } else if (name === "hr") {
        flush();
      } else if (BLOCK.has(name) || hasBlockChild(node)) {
        flush();
        if (hasBlockChild(node)) this.walk(node.children);
        else this.push(textLines(inlineText(node)));
      } else {
        run.push(inlineText(node));
      }
    }
    flush();
  }
}

export function htmlToDmd(html: string, options: HtmlDmdOptions = {}): string {
  const $ = loadHtml(`<div id="dmd-root">${html}</div>`);
  for (const selector of options.drop ?? []) $(selector).remove();
  const root = $("#dmd-root").get(0);
  if (!root) return "";
  const emitter = new Emitter(options.headingShift ?? 0);
  emitter.walk(root.children);
  return normalizeDmd(emitter.blocks.join("\n\n")).text.trim();
}

/** Plain one-line text of an HTML snippet (a title, a summary). */
export function htmlLine(html: string): string {
  const $ = loadHtml(`<div id="dmd-root">${html}</div>`);
  return collapse($("#dmd-root").text());
}
