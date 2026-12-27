import { unzip } from "./zip";
import { unescapeXml } from "./xlsx";

/**
 * The text of a large Word file, read in one pass over word/document.xml.
 * mammoth builds a tree of the whole document, about 25 times its XML in
 * memory: the 44 MB document.xml of psp.cz document 132833 (tisk 8/7, a
 * 2.9 MB file) ran the nightly crawl out of its 1 GB heap every night from
 * 2026-12-25, and would do the same to the web process. This gives what
 * mammoth's extractRawText gives: paragraphs ended by an empty line, tabs,
 * tracked deletions left out, a text box after the paragraph it hangs on.
 * Differs in small things: a check box keeps its sign, a merged table cell its empty
 * line, and <w:sym> characters of symbol fonts are left out.
 */

/** From this size of word/document.xml on, the one-pass reader is used instead of mammoth. */
export const DOCX_LARGE_XML = 8 * 1024 * 1024;
/** A document.xml past this is refused, not unpacked. */
export const DOCX_MAX_XML = 200 * 1024 * 1024;

/** Elements whose content is not the document's text (mc:Choice: its mc:Fallback is read instead). */
const SKIPPED = new Set(["w:del", "w:moveFrom", "mc:Choice", "w:sectPr", "w:sdtPr", "w:tblPr", "w:tcPr", "w:tblGrid"]);

interface Paragraph {
  text: string[];
  /** Paragraphs of a text box inside this one: they follow it. */
  inner: string[];
  /** Its paragraph mark is a tracked deletion: the text joins the next paragraph. */
  joins: boolean;
}

/** word/document.xml → its text. Pure. */
export function documentXmlText(xml: string): string {
  const out: string[] = [];
  const open: Paragraph[] = [];
  const rows: Array<{ start: number; deleted: boolean }> = [];
  let carried: string[] = [];
  let skip = "";
  let depth = 0;
  let inParagraphProps = false;
  let inRowProps = false;
  const tag = /<(\/?)([A-Za-z][\w.-]*:[\w.-]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    const closing = m[1] === "/";
    const name = m[2]!;
    const empty = m[3]!.endsWith("/");
    if (skip) {
      if (name === skip && !empty) depth += closing ? -1 : 1;
      if (depth === 0) skip = "";
      continue;
    }
    const paragraph = open.at(-1);
    if (name === "w:del" && empty) {
      if (inParagraphProps && paragraph) paragraph.joins = true;
      else if (inRowProps && rows.length) rows.at(-1)!.deleted = true;
      continue;
    }
    if (name === "w:pPr") inParagraphProps = !closing && !empty;
    else if (name === "w:trPr") {
      inRowProps = !closing && !empty;
    } else if (name === "w:del" && inRowProps) {
      if (rows.length) rows.at(-1)!.deleted = true;
    } else if (!closing && !empty && SKIPPED.has(name)) {
      skip = name;
      depth = 1;
    } else if (name === "w:tr" && !empty) {
      if (!closing) rows.push({ start: out.length, deleted: false });
      else {
        const row = rows.pop();
        if (row?.deleted) out.length = row.start;
      }
    } else if (name === "w:p") {
      if (empty) (paragraph?.inner ?? out).push("\n\n");
      else if (!closing) {
        open.push({ text: carried, inner: [], joins: false });
        carried = [];
      } else {
        const done = open.pop();
        if (!done) continue;
        const into = open.at(-1)?.inner ?? out;
        if (done.joins) carried = done.text;
        else into.push(done.text.join(""), "\n\n");
        for (const piece of done.inner) into.push(piece);
      }
    } else if (paragraph && !closing && !inParagraphProps) {
      if (name === "w:t" && !empty) {
        const end = xml.indexOf("</w:t>", tag.lastIndex);
        if (end < 0) break;
        paragraph.text.push(unescapeXml(xml.slice(tag.lastIndex, end)));
        tag.lastIndex = end + 6;
      } else if (name === "w:tab") paragraph.text.push("\t");
      else if (name === "w:noBreakHyphen") paragraph.text.push("‑");
      else if (name === "w:softHyphen") paragraph.text.push("­");
    }
  }
  return out.join("");
}

/** The text of a DOCX whose document.xml is large; null for one that is not (mammoth reads it). */
export function largeDocxText(bytes: Uint8Array, from = DOCX_LARGE_XML): string | null {
  const xml = unzip(bytes, { only: (name) => name === "word/document.xml", maxBytes: DOCX_MAX_XML }).get("word/document.xml");
  return xml && xml.length >= from ? documentXmlText(new TextDecoder("utf-8").decode(xml)) : null;
}
