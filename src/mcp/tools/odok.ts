import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { FIND_DESCRIPTION, READ_ONLY, continuationHint, dateRangeError, isoDate, toolFailure } from "./shared";
import { parsePdfPages, pdfNotes } from "./psp";
import {
  SOURCE,
  getOdokComments,
  getOdokFile,
  getOdokMaterial,
  getOdokVersions,
  searchOdok,
  type OdokComment,
  type OdokFile,
  type OdokVersion,
} from "@/src/sources/odok";
import type { OdokMaterial, OdokMaterialSummary } from "@/src/mirror/api/odok";
import { PDF_PAGES_PER_CALL } from "@/src/sources/shared/documents";
import { SourceError } from "@/src/sources/shared/errors";
import { pageOrExcerpt, snippet } from "@/src/sources/shared/text";

const fail = toolFailure(SOURCE);

/** ODok's types of material (type.id), as the catalogue names them. Note NV = návrh VYHLÁŠKY; nařízení vlády is NNV. */
export const ODOK_TYPES = {
  NZ: "Návrh zákona (vládní, z ministerstva)",
  NVZZ: "Návrh věcného záměru zákona",
  NNV: "Návrh nařízení vlády",
  NV: "Návrh vyhlášky",
  PNZ: "Návrh zákona předložený PS — the government's stanovisko to a poslanecký návrh",
  SNZ: "Senátní návrh zákona (stanovisko vlády)",
  NKZ: "Návrh krajského zastupitelstva (stanovisko vlády)",
  ZOS: "Zákonné opatření Senátu",
  UZZ: "Úplné znění zákona",
  NLNV: "Nelegislativní materiál",
} as const;
type OdokType = keyof typeof ODOK_TYPES;
const TYPE_KEYS = Object.keys(ODOK_TYPES) as [OdokType, ...OdokType[]];
const TYPE_TABLE = TYPE_KEYS.map((key) => `${key} = ${ODOK_TYPES[key]}`).join("; ");

/** The states a material passes, the codes the catalogue keeps (status.id). */
const STATUS_TABLE =
  "2 v připomínkovém řízení, 3 připomínkové řízení ukončeno, 7 zařazeno do evidence, 8/8PK zařazeno na jednání (vlády / pracovní komise), 9/9PK projednáno, A zapracovány změny, AS/AN zapracované změny schváleny/neschváleny, B signováno, CE zaevidováno v PSP, D projednávání v PSP, DZ zamítnut v PSP, DZV vzat zpět, E/F předáno Senátu / v Senátu, P předáno prezidentovi, K publikováno ve Sbírce zákonů, U/Y uloženo/skartováno";

const day = (iso: string | null) => iso?.slice(0, 10) ?? "–";

function tiskNote(m: Pick<OdokMaterialSummary, "tisk" | "pspClaimed">): string {
  if (m.tisk) {
    const acts = m.tisk.acts.length ? `, ${m.tisk.acts.map((a) => `${a} Sb.`).join(", ")}` : "";
    return `sněmovní tisk ${m.tisk.number} (${m.tisk.period}. období${acts}) → psp_get_tisk {period: ${m.tisk.period}, number: ${m.tisk.number}}`;
  }
  if (m.pspClaimed) return `ODok names sněmovní tisk ${m.pspClaimed.number} (${m.pspClaimed.period}. období), which the Chamber's records do not hold`;
  return "";
}

/** One line of a list of materials. Pure — unit-tested. */
export function materialLine(m: OdokMaterialSummary, n: number): string {
  const facts = [
    m.authorName ?? m.author,
    m.ref ? `č. j. ${m.ref}` : "",
    m.statusName ?? m.status,
    `od ${day(m.created)}`,
    m.reviewUntil ? `připomínky do ${day(m.reviewUntil)}` : "",
  ].filter(Boolean);
  const tisk = tiskNote(m);
  return `${n}. [${m.type ?? "?"}] ${snippet(m.title, 220)}\n   ${facts.join(", ")}${tisk ? `\n   ${tisk}` : ""}\n   → odok_get_material {pid: "${m.pid}"}  ${m.url}`;
}

/** The lines psp_get_tisk adds about the government's stage of a tisk. Pure — unit-tested. */
export function governmentStageLines(materials: OdokMaterialSummary[]): string[] {
  if (!materials.length) return [];
  return [
    "",
    "Vládní fáze (ODok / eKLEP — připomínkové řízení, verze, vypořádání připomínek, the files before the bill reached the Chamber):",
    ...materials.map(
      (m) =>
        `- [${m.type ?? "?"}] ${snippet(m.title, 160)} — ${[m.authorName ?? m.author, m.statusName ?? m.status, `od ${day(m.created)}`, m.reviewUntil ? `připomínky do ${day(m.reviewUntil)}` : ""].filter(Boolean).join(", ")} → odok_get_material {pid: "${m.pid}"}`,
    ),
  ];
}

function fileLines(files: OdokFile[], indent = "   "): string[] {
  return files.map((f) => `${indent}- ${f.typeName ?? f.type ?? "soubor"}: ${snippet(f.name, 120)}${f.size ? ` (${Math.max(1, Math.round(f.size / 1024))} kB)` : ""} → attachment: "${f.pid}"`);
}

/** The overview of one material. Pure — unit-tested. */
export function materialText(m: OdokMaterial): string {
  const tisk = tiskNote(m);
  const lines = [
    `${m.title}`,
    m.url,
    `${m.typeName ?? m.type ?? ""}${m.type ? ` (${m.type})` : ""}, předkládá ${m.authorName ?? m.author ?? "?"}${m.ref ? `, č. j. ÚV ${m.ref}` : ""}${m.refAuthor ? `, č. j. předkladatele ${m.refAuthor}` : ""}`,
    `Stav: ${m.statusName ?? m.status ?? "?"} (změněno ${day(m.modified)})`,
    `Vloženo ${day(m.created)}${m.reviewUntil ? `, připomínkové řízení do ${day(m.reviewUntil)}` : ""}${m.governmentProgram ? `, program vlády ${m.governmentProgram}` : ""}`,
    ...(tisk ? [`Ve Sněmovně: ${tisk}`] : []),
    ...(m.amends.length ? [`Named in the title (acts it amends): ${m.amends.map((a) => `${a} Sb.`).join(", ")} — esbirka_get_act reads each`] : []),
    ...(m.reviewers.length ? [`Připomínková místa (${m.reviewers.length}): ${snippet(m.reviewers.join(", "), 700)}`] : []),
    ...(m.keywords.length ? [`Klíčová slova: ${m.keywords.join(", ")}`] : []),
    ...(m.lawAreas.length ? [`Oblasti práva: ${m.lawAreas.join(", ")}`] : []),
    ...(m.description ? ["", `Popis: ${m.description}`] : []),
    ...(m.reason ? ["", `Důvod předložení: ${m.reason}`] : []),
    "",
    m.attachments.length
      ? `Files of the latest version (${m.attachments.length}):\n${fileLines(m.attachments.map((a) => ({ pid: a.pid, type: a.type, typeName: a.type_name, name: a.name, size: a.size }))).join("\n")}`
      : "The latest version lists no files.",
    "",
    `Next: show: "versions" — every version with its files (verze do připomínkového řízení, verze pro jednání vlády, projednaná verze; the důvodová zpráva, RIA, platné znění s vyznačením změn, vypořádání připomínek); show: "comments" — who commented in the připomínkové řízení (zásadní / doporučující / bez připomínek) with the files; attachment: "<pid>" — the text of one file.`,
  ];
  return lines.join("\n");
}

/** The versions of a material. Pure — unit-tested. */
export function versionsText(m: Pick<OdokMaterial, "title" | "url">, versions: OdokVersion[]): string {
  if (!versions.length) return `${m.title}\n${m.url}\n\nODok lists no versions of this material.`;
  return [
    m.title,
    m.url,
    `Versions (${versions.length}, oldest first) — read a file with attachment: "<pid>":`,
    ...versions.flatMap((v, i) => [`${i + 1}. ${day(v.date)} ${v.kind ?? "verze"}${v.status ? ` — ${v.status}` : ""}${v.files.length ? "" : " (no files)"}`, ...fileLines(v.files)]),
  ].join("\n");
}

/** The comments of the připomínkové řízení. Pure — unit-tested. */
export function commentsText(m: Pick<OdokMaterial, "title" | "url">, comments: OdokComment[]): string {
  if (!comments.length) return `${m.title}\n${m.url}\n\nODok lists no comments on this material.`;
  const counts = new Map<string, number>();
  for (const c of comments) counts.set(c.kind ?? "?", (counts.get(c.kind ?? "?") ?? 0) + 1);
  const withText = comments.filter((c) => c.files.length);
  return [
    m.title,
    m.url,
    `Připomínky (${comments.length}: ${[...counts].map(([k, n]) => `${k} ${n}`).join(", ")}) — the text of a comment is in its file (attachment: "<pid>"); how the předkladatel settled them is the vypořádání (tabulka) among the files of a later version (show: "versions"):`,
    ...comments.flatMap((c, i) => [`${i + 1}. ${c.from ?? "?"} — ${c.kind ?? "?"}, ${day(c.date)}${c.ref ? `, č. j. ${c.ref}` : ""}`, ...fileLines(c.files)]),
    ...(withText.length ? [] : ["(No comment carries a file.)"]),
  ].join("\n");
}

export function registerOdok(server: McpServer): void {
  server.registerTool(
    "odok_search",
    {
      title: "ODok / eKLEP: find the government's legislative materials",
      description:
        `Find materials of the government's legislative stage in ODok / eKLEP (Úřad vlády) — návrhy zákonů, nařízení vlády, vyhlášek and věcných záměrů from the ministries, and the government's stanoviska to poslanecké and senátní návrhy — from 2007 on, kept in the Dawmain database (the catalogue, nightly). This is where a bill is BEFORE the Chamber: the připomínkové řízení, the versions, the government's approval; and where drafts are that never reached it (a vyhláška or nařízení vlády never does). Search by words (title, description, reason, keywords), by the act a draft amends (act: "273/2008" — the acts its title names: what is being prepared to change a statute), by předkladatel, type, state, by the date it was entered, or what is in the připomínkové řízení on a day (open_on). Each hit names its sněmovní tisk when it became one; odok_get_material reads one.`,
      inputSchema: z.object({
        query: z.string().optional().describe("Words that must all occur in the title, description, reason or keywords (diacritics and case ignored): 'zaměstnanost', 'kybernetická bezpečnost'."),
        act: z.string().optional().describe("Sbírka number of an act the material's title names — '262/2006' or '262/2006 Sb.': the drafts amending it."),
        types: z.array(z.enum(TYPE_KEYS)).optional().describe(`Type of material: ${TYPE_TABLE}.`),
        author: z.string().optional().describe("Předkladatel: ODok's code (MV, MSP, MPSV, MF, MPO, MZD …) or words of its name ('spravedlnosti')."),
        statuses: z.array(z.string().regex(/^[A-Z0-9]{1,6}$/)).optional().describe(`State codes: ${STATUS_TABLE}.`),
        open_on: isoDate.optional().describe("YYYY-MM-DD: materials whose připomínkové řízení runs on this day (entered by then, deadline not passed) — today's date for what is being commented on now."),
        created_from: isoDate.optional().describe("Entered into ODok on or after (YYYY-MM-DD)."),
        created_to: isoDate.optional().describe("Entered into ODok on or before (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(25).default(10),
        page: z.number().int().min(1).default(1),
      }),
      outputSchema: z.object({
        total: z.number(),
        items: z.array(
          z.object({
            pid: z.string(),
            type: z.string().nullable(),
            title: z.string(),
            author: z.string().nullable(),
            status: z.string().nullable(),
            created: z.string().nullable(),
            review_until: z.string().nullable(),
            tisk: z.object({ period: z.number(), number: z.number() }).nullable(),
            url: z.string(),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async ({ query, act, types, author, statuses, open_on, created_from, created_to, limit, page }) => {
      try {
        if (!query?.trim() && !act?.trim() && !types?.length && !author?.trim() && !statuses?.length && !open_on && !created_from && !created_to) {
          throw new SourceError(SOURCE, "INPUT_INVALID", "No criterion was given.", "Pass words (query), an act (act: '262/2006'), a předkladatel, a type, a state or dates.");
        }
        const rangeError = dateRangeError(created_from, created_to, "created");
        if (rangeError) throw new SourceError(SOURCE, "INPUT_INVALID", rangeError, "created_from must not be after created_to.");
        const offset = (page - 1) * limit;
        const result = await searchOdok({ query, act, types, author, statuses, openOn: open_on, from: created_from, to: created_to, limit, offset });
        const criteria = [
          query?.trim() ? `"${query.trim()}"` : "",
          act?.trim() ? `naming act ${act.trim()}` : "",
          types?.length ? `type ${types.join("/")}` : "",
          author?.trim() ? `from ${author.trim()}` : "",
          statuses?.length ? `state ${statuses.join("/")}` : "",
          open_on ? `in připomínkové řízení on ${open_on}` : "",
          created_from || created_to ? `entered ${created_from ?? "…"} – ${created_to ?? "…"}` : "",
        ]
          .filter(Boolean)
          .join(", ");
        let text: string;
        if (!result.hits.length) {
          text =
            offset > 0 && result.total
              ? `No more materials: the ${result.total} matches end before page ${page}.`
              : `No ODok material ${criteria}. The catalogue holds the government's materials from 2007; words must all occur — try fewer, or another form of the word; a draft's title names the act it amends ('mění zákon č. 262/2006 Sb.'), so act: finds amendments, not new codes.`;
        } else {
          text = [
            `${result.total} ODok materials ${criteria} — ${offset + 1}–${offset + result.hits.length}, title matches first, then the newest change:`,
            ...result.hits.map((m, i) => materialLine(m, offset + i + 1)),
            ...(result.total > offset + result.hits.length ? [`More: page: ${page + 1} (same arguments).`] : []),
          ].join("\n");
        }
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            total: result.total,
            items: result.hits.map((m) => ({
              pid: m.pid,
              type: m.type,
              title: m.title,
              author: m.authorName ?? m.author,
              status: m.statusName ?? m.status,
              created: m.created,
              review_until: m.reviewUntil,
              tisk: m.tisk ? { period: m.tisk.period, number: m.tisk.number } : null,
              url: m.url,
            })),
          },
        };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "odok_get_material",
    {
      title: "ODok / eKLEP: one material — versions, comments, files",
      description:
        `One material of the government's legislative stage (ODok / eKLEP) by pid: its type, předkladatel, state, the připomínkové řízení and who was invited, the reason for it, the sněmovní tisk it became, and the files of its latest version. show: "versions" lists every version (verze do připomínkového řízení, verze pro jednání vlády, projednaná verze …) with its files — návrh, důvodová zpráva, RIA, platné znění s vyznačením změn, vypořádání připomínek; show: "comments" lists the comments of the připomínkové řízení by who made them (zásadní / doporučující / bez připomínek). attachment: "<pid>" reads one file (PDF in windows of ${PDF_PAGES_PER_CALL} pages, DOCX whole). Versions, comments and files are read from the ODok portal for this one material — call them when the user's question needs them, one material at a time.`,
      inputSchema: z.object({
        pid: z.string().regex(/^[A-Z0-9]{8,20}$/).describe("The material's ODok identifier (KORND34KYGTD) — from odok_search or psp_get_tisk's Vládní fáze."),
        show: z.enum(["overview", "versions", "comments"]).default("overview"),
        attachment: z.string().regex(/^[A-Z0-9]{8,20}$/).optional().describe("A file's pid from this material's file lists: its text."),
        pdf_pages: z
          .string()
          .regex(/^\d+(?:-\d+)?$/)
          .optional()
          .describe(`With attachment, a PDF only: physical pages to convert, '61-120' or '61' (default 1-${PDF_PAGES_PER_CALL}).`),
        find: z.string().optional().describe(FIND_DESCRIPTION),
        page: z.number().int().min(1).default(1),
      }),
      annotations: READ_ONLY,
    },
    async ({ pid, show, attachment, pdf_pages, find, page }) => {
      try {
        if (attachment) {
          const doc = await getOdokFile(attachment, parsePdfPages(pdf_pages));
          const paged = pageOrExcerpt(doc.text, page, find);
          const notes = pdfNotes(doc, paged.has_more, find);
          return {
            content: [{ type: "text", text: `${doc.url} (file of ODok material ${pid})${notes.length ? `\n${notes.join("\n")}` : ""}\n\n${paged.text}${continuationHint(paged)}` }],
          };
        }
        const material = await getOdokMaterial(pid);
        if (show === "versions") return { content: [{ type: "text", text: versionsText(material, await getOdokVersions(pid)) }] };
        if (show === "comments") return { content: [{ type: "text", text: commentsText(material, await getOdokComments(pid)) }] };
        return { content: [{ type: "text", text: materialText(material) }] };
      } catch (error) {
        return fail(error);
      }
    },
  );
}
