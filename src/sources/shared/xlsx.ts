import { unzip } from "./zip";

/**
 * The text of an Excel workbook (XLSX): each sheet under its name, each row
 * on a line with its cells joined by " | ", empty rows and cells left out.
 * Sněmovní tisky attach tables this way (the state closing account, RIA
 * tables) and psp.cz serves them as documents among the Word files. An empty
 * cell between filled ones stays, as an empty field, so that a value stands
 * under its column's heading. Values as the file stores them: a formula's
 * last result, a number without its format (rounded to 12 significant
 * digits, past which Excel stores only noise), a date as Excel's serial
 * number. Pure.
 */

/** A workbook past this many characters of text is cut there, with a note (a tisk's tables run to a few hundred thousand). */
export const XLSX_MAX_CHARS = 2_000_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The text runs of a string item (<si>, <is>): every <t>, phonetic runs (<rPh>) left out. */
function runsOf(xml: string): string {
  const plain = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let text = "";
  for (const m of plain.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) text += unescapeXml(m[1]!);
  return text;
}

function attribute(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
}

/** "xl/worksheets/sheet1.xml" from a target relative to xl/ (or absolute, "/xl/…"). */
/** 0 for column A, 25 for Z, 26 for AA: from a cell reference ("AB12"). */
function columnOf(ref: string | undefined): number | null {
  const letters = /^([A-Z]+)\d/.exec(ref ?? "")?.[1];
  if (!letters) return null;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** "387205.11681" for Excel's 387205.11681000004; text that is not a number stays as it is. */
function numberText(value: string): string {
  const n = Number(value);
  return value.trim() !== "" && Number.isFinite(n) ? String(Number(n.toPrecision(12))) : value;
}

function partPath(target: string): string {
  return target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
}

export function xlsxText(bytes: Uint8Array): string {
  const files = unzip(bytes);
  const read = (name: string) => {
    const file = files.get(name);
    return file ? new TextDecoder("utf-8").decode(file) : null;
  };
  const workbook = read("xl/workbook.xml");
  if (workbook === null) throw new Error("not an Excel workbook (no xl/workbook.xml)");
  const targets = new Map<string, string>();
  for (const m of (read("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attribute(m[0], "Id");
    const target = attribute(m[0], "Target");
    if (id && target) targets.set(id, partPath(target));
  }
  const shared = [...(read("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => runsOf(m[1] ?? ""));
  const out: string[] = [];
  let length = 0;
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unescapeXml(attribute(m[0], "name") ?? "");
    const target = targets.get(attribute(m[0], "r:id") ?? "");
    const sheet = target ? read(target) : null;
    if (!sheet) continue;
    const rows: Array<Array<[number, string]>> = [];
    for (const row of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: Array<[number, string]> = [];
      for (const cell of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = attribute(` ${cell[1]}`, "t");
        const inner = cell[2] ?? "";
        const value = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let text = "";
        if (type === "s") text = value !== undefined ? (shared[Number(value)] ?? "") : "";
        else if (type === "inlineStr") text = runsOf(inner);
        else if (type === "b") text = value === "1" ? "PRAVDA" : value === "0" ? "NEPRAVDA" : "";
        else if (type === "str" || type === "e") text = value !== undefined ? unescapeXml(value) : "";
        else if (value !== undefined) text = numberText(unescapeXml(value));
        text = text.replace(/\s+/g, " ").trim();
        // A cell without a reference follows the one before it.
        if (text) cells.push([columnOf(attribute(` ${cell[1]}`, "r")) ?? (cells.at(-1)?.[0] ?? -1) + 1, text]);
      }
      if (cells.length) rows.push(cells);
    }
    // Columns from the sheet's first filled one: a table that starts in column B does not open with an empty field.
    const first = Math.min(...rows.map((cells) => cells[0]![0]));
    const lines = rows.map((cells) => {
      const fields: string[] = [];
      for (const [column, text] of cells) {
        while (fields.length < column - first) fields.push("");
        fields.push(text);
      }
      return fields.join(" | ");
    });
    if (!lines.length) continue;
    const block = `## List: ${name}\n\n${lines.join("\n")}`;
    if (length + block.length > XLSX_MAX_CHARS) {
      out.push(`[The workbook goes on past ${XLSX_MAX_CHARS.toLocaleString("en")} characters; the rest is in the file itself.]`);
      break;
    }
    out.push(block);
    length += block.length + 2;
  }
  return out.join("\n\n");
}
