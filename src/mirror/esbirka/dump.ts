import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

/**
 * The open data of e-Sbírka (CC BY 4.0), published every night at
 * https://opendata.eselpoint.gov.cz/datove-sady-esbirka/ as gzipped JSON:
 *
 *   001PravniAktZneni          every time version (znění) of every act, with
 *                              its dates, the act it belongs to and its links
 *                              to other acts (172 MB gz)
 *   003PravniAktZneniFragment  every node of every version: its ELI path, its
 *                              place in the text and the fragment it shows
 *                              (1.2 GB gz, 33 GB of JSON)
 *   004PravniAktFragment       every fragment's text (XHTML) and type, shared
 *                              by the versions that did not change it (510 MB gz)
 *   006PravniAktMetadata       the act's own data (repeal, short title, kind)
 *
 * Each file is ONE pretty-printed object `{ "položky": [ … ] }`, far too big
 * to parse whole. Its items start with "{" and end with "}" or "}," in the
 * first column, and nothing nested inside them does (it is indented), so the
 * items are cut out line by line and parsed one at a time. `keep` looks at
 * the item's lines before it is parsed: a reader after a few versions skips
 * the JSON of the other 29 million nodes.
 */

export const ESBIRKA_DUMP_BASE = "https://opendata.eselpoint.gov.cz/datove-sady-esbirka";

export const ESBIRKA_DUMPS = {
  versions: "001PravniAktZneni.json.gz",
  nodes: "003PravniAktZneniFragment.json.gz",
  fragments: "004PravniAktFragment.json.gz",
  metadata: "006PravniAktMetadata.json.gz",
} as const;

export type EsbirkaDump = keyof typeof ESBIRKA_DUMPS;

export type DumpItem = Record<string, unknown>;

export interface ReadDumpOptions {
  /** Called with the item's lines before parsing; false skips it unparsed. */
  keep?: (lines: string[]) => boolean;
}

/** The items of one dump read from a stream of its (unzipped) JSON. */
export async function* readDumpItems(input: Readable, options: ReadDumpOptions = {}): AsyncGenerator<DumpItem> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  let started = false;
  let item: string[] | null = null;
  for await (const line of lines) {
    if (!started) {
      if (line.startsWith('"položky"')) started = true;
      continue;
    }
    if (line.startsWith("{")) {
      item = [line];
      continue;
    }
    if (!item) continue;
    item.push(line);
    if (!line.startsWith("}")) continue;
    const whole = item;
    item = null;
    if (options.keep && !options.keep(whole)) continue;
    const text = whole.join("\n").replace(/,\s*$/, "");
    yield JSON.parse(text) as DumpItem;
  }
  if (!started) throw new Error('not an e-Sbírka dump: no "položky" array');
}

/** The items of a downloaded dump file (gzipped). */
export function readDumpFile(file: string, options: ReadDumpOptions = {}): AsyncGenerator<DumpItem> {
  return readDumpItems(createReadStream(file).pipe(createGunzip()), options);
}

/** The value of the first `  "key" : …` line of an item, unparsed ("\"esel-esb:eli/cz/sb/2012/89\""), or null. */
export function lineValue(lines: string[], key: string): string | null {
  const prefix = `  "${key}" : `;
  for (const line of lines) if (line.startsWith(prefix)) return line.slice(prefix.length).replace(/,$/, "");
  return null;
}
