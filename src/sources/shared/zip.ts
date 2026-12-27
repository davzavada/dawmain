import { inflateRawSync } from "node:zlib";

/**
 * ZIP without a library: stored and deflated entries, read from the central
 * directory. The open data of psp.cz (tisky.zip) and the Office files
 * attached to documents (DOCX, XLSX) are both such archives.
 */

/** The files of a ZIP archive by name (`only`: those it names; `maxBytes`: a file unpacking past it throws). Pure. */
export function unzip(zip: Uint8Array, options: { only?: (name: string) => boolean; maxBytes?: number } = {}): Map<string, Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("not a ZIP archive (no end of central directory)");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const files = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("broken ZIP central directory");
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (options.only && !options.only(name)) continue;
    const dataAt = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = zip.subarray(dataAt, dataAt + compressed);
    if (method === 0) files.set(name, data);
    else if (method === 8) files.set(name, new Uint8Array(inflateRawSync(data, options.maxBytes ? { maxOutputLength: options.maxBytes } : {})));
    else throw new Error(`ZIP entry ${name}: compression method ${method} is not supported`);
  }
  return files;
}
