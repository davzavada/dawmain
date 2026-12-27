import { readFileSync } from "node:fs";
import path from "node:path";
import mammoth from "mammoth";
import { describe, expect, it } from "vitest";
import { readDoc, MARK_BYTES } from "@/src/mirror/psp/sync";
import type { DocInput } from "@/src/mirror/psp/store";
import { documentXmlText, largeDocxText } from "@/src/sources/shared/docx-text";
import { unzip } from "@/src/sources/shared/zip";

const FIXTURE = readFileSync(path.join(__dirname, "fixtures", "slovlex", "lp-doc-predkladacia.docx"));
const p = (inner: string) => `<w:p w:rsidR="1"><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>${inner}</w:p>`;
const r = (text: string) => `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;

describe("the one-pass reader of large Word files", () => {
  it("reads a real file as mammoth does", async () => {
    expect(largeDocxText(FIXTURE, 0)).toBe((await mammoth.extractRawText({ buffer: FIXTURE })).value);
  });

  it("leaves a small file to mammoth", () => {
    expect(largeDocxText(FIXTURE)).toBeNull();
  });

  it("entities, tabs, and what tracked changes deleted", () => {
    expect(documentXmlText(`<w:body>${p(r("§ 1 &amp; 2 ") + "<w:r><w:tab/></w:r>" + `<w:del w:id="1">${r("pryč")}</w:del><w:ins w:id="2">${r("nové")}</w:ins>`)}<w:p/></w:body>`)).toBe("§ 1 & 2 \tnové\n\n\n\n");
    expect(documentXmlText(`<w:tbl><w:tr><w:trPr><w:del w:id="1"/></w:trPr><w:tc>${p(r("smazaný řádek"))}</w:tc></w:tr><w:tr><w:tc>${p(r("řádek"))}</w:tc></w:tr></w:tbl>`)).toBe("řádek\n\n");
    expect(documentXmlText(`<w:p><w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr>${r("a")}</w:p>${p(r("b"))}`)).toBe("ab\n\n");
  });

  it("a text box once, after its paragraph", () => {
    const box = `<w:txbxContent>${p(r("rámeček"))}</w:txbxContent>`;
    expect(documentXmlText(p(`${r("odstavec")}<w:r><mc:AlternateContent><mc:Choice Requires="wps">${box}</mc:Choice><mc:Fallback><w:pict>${box}</w:pict></mc:Fallback></mc:AlternateContent></w:r>`))).toBe("odstavec\n\nrámeček\n\n");
  });

  it("refuses to unpack a file past the limit", () => {
    expect(() => unzip(FIXTURE, { maxBytes: 100 })).toThrow();
    expect([...unzip(FIXTURE, { only: (n) => n === "word/document.xml" }).keys()]).toEqual(["word/document.xml"]);
  });
});

describe("a large file is marked before its conversion", () => {
  const read = async (size: number) => {
    const bytes = new Uint8Array(size);
    bytes.set(new TextEncoder().encode("%PDF-1.4"));
    const marked: DocInput[] = [];
    let markedFirst = false;
    const doc = await readDoc(
      7,
      {
        fetch: async (url) => ({ bytes, url, contentType: null }) as never,
        converters: {
          pdf: async () => {
            markedFirst = marked.length > 0;
            return { text: "text", pages: 1, range: [1, 1], warnings: [] };
          },
          docx: async () => "",
        },
      },
      async (d) => void marked.push(d),
    );
    return { doc, marked, markedFirst };
  };

  it("so that one which kills the process is passed over next time", async () => {
    const { doc, marked, markedFirst } = await read(MARK_BYTES);
    expect(markedFirst).toBe(true);
    expect(marked[0]!.error?.message).toContain("did not finish");
    expect(doc).toMatchObject({ error: null, pages: 1 });
    expect((await read(1_000)).marked).toHaveLength(0);
  });
});
