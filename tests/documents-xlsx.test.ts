import { describe, expect, it, vi } from "vitest";
import { GuidanceHttpError } from "@/src/mirror/guidance/fetch";
import { readDoc } from "@/src/mirror/psp/sync";
import { extractDocument, sniffDocument } from "@/src/sources/shared/documents";
import { SourceError } from "@/src/sources/shared/errors";
import { xlsxText } from "@/src/sources/shared/xlsx";
import { sampleXlsx, storedZip } from "./helpers/zip";

const converters = {
  pdf: vi.fn(async () => ({ unavailable: "broken" as const })),
  docx: vi.fn(async () => "Důvodová zpráva"),
};

describe("an Excel table among a tisk's documents", () => {
  it("is told from a Word file by its entries", () => {
    expect(sniffDocument(sampleXlsx())).toBe("xlsx");
    expect(sniffDocument(storedZip([["word/document.xml", "<w:document/>"]]))).toBe("docx");
    expect(sniffDocument(storedZip([["readme.txt", "hi"]]))).toBe("zip");
  });

  it("reads as text: each sheet under its name in the workbook's order, a row a line, each value under its column", () => {
    expect(xlsxText(sampleXlsx())).toBe(
      ["## List: Obal", "", "Kapitola 301", "", "## List: 301 & 302", "", "Ukazatel |  | Skutečnost (tis. Kč)", "Příjmy celkem |  | 387205.11681"].join("\n"),
    );
  });

  it("goes through extractDocument as xlsx, never to the Word converter", async () => {
    const bytes = sampleXlsx();
    const doc = await extractDocument("psp", { bytes: bytes.buffer.slice(0) as ArrayBuffer, url: "https://x.test/265652" }, [1, 60], { converters });
    expect(doc).toMatchObject({ format: "xlsx", text: expect.stringContaining("Příjmy celkem |  | 387205.11681") });
    expect(converters.docx).not.toHaveBeenCalled();
  });

  it("a Word file the converter cannot open is a refusal with its link, not a crash", async () => {
    const broken = { ...converters, docx: vi.fn(async () => Promise.reject(new Error("Could not find the body element"))) };
    const bytes = storedZip([["word/document.xml", "<nonsense/>"]]);
    const read = extractDocument("psp", { bytes: bytes.buffer.slice(0) as ArrayBuffer, url: "https://x.test/1" }, [1, 60], { label: "1", converters: broken });
    await expect(read).rejects.toBeInstanceOf(SourceError);
    await expect(read).rejects.toMatchObject({ kind: "UPSTREAM_ERROR", hint: "Open it yourself: https://x.test/1" });
  });
});

describe("the crawler's readDoc", () => {
  const serve = (body: Uint8Array) => async (url: string) => {
    if (url.includes("pdf=1")) throw new GuidanceHttpError(404, url);
    return { url, contentType: "application/octet-stream", bytes: body };
  };

  it("stores an Excel table's text", async () => {
    const doc = await readDoc(265652, { fetch: serve(sampleXlsx()), converters });
    expect(doc).toMatchObject({ id: 265652, format: "xlsx", error: null, text: expect.stringContaining("## List: 301 & 302") });
  });

  it("stores the refusal of a Word file that does not open instead of failing the whole tisk", async () => {
    const broken = { ...converters, docx: vi.fn(async () => Promise.reject(new Error("Could not find the body element"))) };
    const doc = await readDoc(265653, { fetch: serve(storedZip([["word/document.xml", "<x/>"]])), converters: broken });
    expect(doc).toMatchObject({ id: 265653, format: "docx", text: null, error: { kind: "UPSTREAM_ERROR" } });
  });
});
