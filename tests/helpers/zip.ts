/** A minimal stored ZIP (no compression, CRC left zero: the readers here do not check it). */
export function storedZip(entries: Array<[string, string]>): Uint8Array {
  const enc = new TextEncoder();
  const chunks: number[] = [];
  const central: number[] = [];
  const u16 = (arr: number[], v: number) => arr.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (arr: number[], v: number) => arr.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  for (const [name, content] of entries) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(content);
    const offset = chunks.length;
    u32(chunks, 0x04034b50);
    u16(chunks, 20); u16(chunks, 0); u16(chunks, 0); u16(chunks, 0); u16(chunks, 0);
    u32(chunks, 0); u32(chunks, data.length); u32(chunks, data.length);
    u16(chunks, nameBytes.length); u16(chunks, 0);
    chunks.push(...nameBytes, ...data);
    u32(central, 0x02014b50);
    u16(central, 20); u16(central, 20); u16(central, 0); u16(central, 0); u16(central, 0); u16(central, 0);
    u32(central, 0); u32(central, data.length); u32(central, data.length);
    u16(central, nameBytes.length); u16(central, 0); u16(central, 0); u16(central, 0); u16(central, 0);
    u32(central, 0); u32(central, offset);
    central.push(...nameBytes);
  }
  const cdOffset = chunks.length;
  const eocd: number[] = [];
  u32(eocd, 0x06054b50);
  u16(eocd, 0); u16(eocd, 0); u16(eocd, entries.length); u16(eocd, entries.length);
  u32(eocd, central.length); u32(eocd, cdOffset); u16(eocd, 0);
  return new Uint8Array([...chunks, ...central, ...eocd]);
}

/** A small workbook in the shape psp.cz serves (tisk 45/10, the state closing account): shared strings, a formula's noisy result, an inline string, gaps between cells. */
export function sampleXlsx(): Uint8Array {
  const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  return storedZip([
    ["[Content_Types].xml", "<Types/>"],
    ["xl/workbook.xml", `<workbook ${main}><sheets><sheet name="Obal" sheetId="2" r:id="rId2"/><sheet name="301 &amp; 302" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    [
      "xl/_rels/workbook.xml.rels",
      '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    ],
    ["xl/sharedStrings.xml", `<sst ${main}><si><t>Ukazatel</t></si><si><r><t>Příjmy </t></r><r><t xml:space="preserve">celkem</t></r></si><si><t>Kapitola 301</t></si></sst>`],
    [
      "xl/worksheets/sheet1.xml",
      `<worksheet ${main}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="3"/><c r="C1" t="inlineStr"><is><t>Skutečnost (tis. Kč)</t></is></c></row><row r="2"><c r="A2" s="1"/></row><row r="3"><c r="A3" t="s"><v>1</v></c><c r="C3"><f>SUM(C4:C9)</f><v>387205.11681000004</v></c></row></sheetData></worksheet>`,
    ],
    ["xl/worksheets/sheet2.xml", `<worksheet ${main}><sheetData><row r="8"><c r="F8" t="s"><v>2</v></c></row></sheetData></worksheet>`],
  ]);
}
