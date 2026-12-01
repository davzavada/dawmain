import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { READ_ONLY, lenientBool, toolFailure } from "./shared";
import {
  DETAILS_FULL,
  SOURCE,
  getInfosoudCase,
  summarize,
  type InfosoudCase,
  type InfosoudEvent,
  type InfosoudSummary,
} from "@/src/sources/infosoud";

const fail = toolFailure(SOURCE);

/** '2026-12-01T07:38:38+01:00' → '2026-12-01 07:38' — the court's own clock, as the page shows it. */
function shortTimestamp(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(value);
  return match ? `${match[1]} ${match[2]}` : value;
}

/** A table cell: one line, no pipe that would break the row. */
function cell(value: string): string {
  return value.replace(/\s+/g, " ").replace(/\|/g, "/").trim();
}

function eventDetails(event: InfosoudEvent): string {
  const parts: string[] = [];
  if (event.cancelled) parts.push("ZRUŠENO");
  if (event.other) parts.push(`→ ${event.other.caseNumber}, ${event.other.court}`);
  for (const item of event.attributes ?? []) parts.push(`${item.label}: ${item.value}`);
  return cell(parts.join("; "));
}

/** „Průběh řízení“ as the infoSoud page lists it — every event, in the order the court gives — with what the details added. Pure. */
export function eventsTable(events: InfosoudEvent[]): string[] {
  return ["| Datum | Událost | Podrobnosti |", "|---|---|---|", ...events.map((event) => `| ${event.date} | ${cell(event.label)} | ${eventDetails(event)} |`)];
}

function legalForceLines(summary: InfosoudSummary, record: InfosoudCase): string[] {
  const perDecision = summary.decisions.filter((decision) => decision.legalForce).map((decision) => `${decision.type?.toLowerCase() ?? "rozhodnutí"} ze dne ${decision.date}: právní moc ${decision.legalForce}`);
  const lines: string[] = [];
  if (summary.legalForce.length) {
    lines.push(`Právní moc: věc pravomocně skončena ${summary.legalForce.join(", ")} (událost „Datum pravomocného ukončení věci“).`);
  } else if (perDecision.length) {
    lines.push("Právní moc: událost pravomocného ukončení věci v záznamu není, soud ale vyznačil právní moc u rozhodnutí.");
  } else if (record.courtType === "ns") {
    lines.push("Právní moc: Nejvyšší soud ji v infoSoudu neeviduje (rozhodnutí o dovolání nabývá právní moci doručením).");
  } else {
    lines.push(
      "Právní moc: infoSoud ji NEEVIDUJE — v záznamu není událost „Datum pravomocného ukončení věci“ ani datum právní moci u přečtených rozhodnutí." +
        (record.courtType === "ks" && summary.previousCase ? ` U odvolacího soudu to je běžné: právní moc věci eviduje soud prvního stupně (předcházející věc ${summary.previousCase}).` : ""),
    );
  }
  for (const line of perDecision) lines.push(`- ${line}`);
  if (summary.reopenedOn) lines.push(`- Pozor: ${summary.reopenedOn} věc obživla (konečné rozhodnutí bylo zrušeno a v řízení se pokračuje).`);
  return lines;
}

function decisionLines(summary: InfosoudSummary): string[] {
  if (!summary.decisions.length) return [];
  return [
    "Rozhodnutí:",
    ...summary.decisions.map((decision) => {
      if (!decision.detailRead) return `- ${decision.date} (podrobnosti nenačteny — full: true)`;
      return `- ${[
        `${decision.date} ${decision.type?.toLowerCase() ?? "rozhodnutí"}`,
        decision.final ? "vyřizuje věc" : undefined,
        decision.result ? `výsledek: ${decision.result}` : undefined,
        decision.legalForce ? `právní moc ${decision.legalForce}` : undefined,
        decision.setAside ? "ROZHODNUTÍ BYLO ZRUŠENO" : undefined,
      ]
        .filter(Boolean)
        .join("; ")}`;
    }),
  ];
}

function remedyLines(summary: InfosoudSummary, record: InfosoudCase): string[] {
  const lines: string[] = [];
  if (!summary.remediesFiled) {
    lines.push("Opravné prostředky: infoSoud u této věci žádný podaný neeviduje.");
  } else {
    lines.push(`Opravné prostředky: podáno ${summary.remediesFiled}, vyřízeno ${summary.remediesResolved} (počty událostí „Podán opravný prostředek“ / „Vyřízení opravného prostředku“).`);
    for (const remedy of summary.remedies) {
      if (remedy.resolved === undefined) {
        lines.push(`- podán ${remedy.filed} (podrobnosti nenačteny — full: true)`);
        continue;
      }
      lines.push(
        `- podán ${remedy.filed}: ${[
          [remedy.kind, remedy.against ? `(${remedy.against})` : undefined].filter(Boolean).join(" ") || "opravný prostředek",
          remedy.sentUp ? `předložen II. stupni ${remedy.sentUp}` : undefined,
          remedy.resolved
            ? `VYŘÍZEN${remedy.resolvedOn ? ` ${remedy.resolvedOn}` : ""}${remedy.result ? ` — ${remedy.result}` : ""}`
            : "NEVYŘÍZEN (záznam neuvádí výsledek ani datum vyřízení)",
        ]
          .filter(Boolean)
          .join("; ")}`,
      );
    }
  }
  if (summary.elsewhere.length) {
    lines.push("Řízení u jiného soudu:");
    for (const item of summary.elsewhere) {
      lines.push(`- ${item.caseNumber} — ${item.court}, od ${item.since} (${item.label}) → infosoud_get_case {case_number: "${item.caseNumber}", court: "${item.courtCode}"}`);
    }
  } else if (record.courtType !== "ns") {
    lines.push("Řízení u jiného soudu: záznam žádné neuvádí (ani odvolací, ani dovolací).");
  }
  return lines;
}

/**
 * The whole answer as text: what the record says about the case's fate
 * first (právní moc, rozhodnutí, opravné prostředky, the higher court's
 * značka, hearings ahead), then the infoSoud table itself. Pure.
 */
export function infosoudCaseText(record: InfosoudCase, summary: InfosoudSummary): string {
  const lines: string[] = [];
  lines.push(`${record.caseNumber} — ${record.court}${record.superiorCourt ? ` (nadřízený soud: ${record.superiorCourt})` : ""}`);
  if (record.state) lines.push(`Stav řízení: ${record.state}${record.stateSince ? ` (od ${record.stateSince})` : ""}`);
  if (record.intake) lines.push(`Druh nápadu: ${record.intake}`);
  const opening = [summary.subject ? `Předmět řízení: ${summary.subject}` : undefined, summary.previousCase ? `Předcházející věc: ${summary.previousCase}` : undefined].filter(Boolean);
  if (opening.length) lines.push(opening.join(" · "));
  if (summary.disposal) lines.push(`Způsob vyřízení: ${summary.disposal}`);
  if (record.related.length) lines.push(`Navazné věci: ${record.related.join("; ")}`);
  lines.push("");
  lines.push(...legalForceLines(summary, record));
  lines.push(...decisionLines(summary));
  lines.push(...remedyLines(summary, record));
  if (summary.hearings.length) {
    lines.push("Nařízená jednání (dosud neproběhlá):");
    for (const hearing of summary.hearings) lines.push(`- ${[hearing.date, hearing.kind, hearing.room].filter(Boolean).join(" — ")}`);
  }
  lines.push("");
  lines.push(`Průběh řízení (tabulka infoSoudu, událostí: ${record.events.length}; u „Nařízení jednání“ je datum den jednání):`);
  lines.push(...eventsTable(record.events));
  lines.push("");
  const notes: string[] = [];
  if (record.validAt) notes.push(`Údaje platné k ${shortTimestamp(record.validAt)} (poslední export soudu).`);
  if (record.detailsLeft > 0) notes.push(`Podrobnosti načteny u ${record.events.length - record.detailsLeft} z ${record.events.length} událostí — full: true načte všechny (nejvýš ${DETAILS_FULL}).`);
  if (record.detailsFailed > 0) notes.push(`U ${record.detailsFailed} událostí infoSoud podrobnosti nevrátil.`);
  notes.push(`Ověření: ${record.url}`);
  lines.push(notes.join(" "));
  lines.push(
    "(infoSoud is informative only and holds no decision texts or parties. State what the record says and as of when: write „pravomocné“ only with a date printed above — the date the whole case became final need not be the právní moc of each výrok, and remedies can follow it (costs, a later usnesení). A remedy marked NEVYŘÍZEN is pending as far as the record goes. Follow a značka at another court with the call shown.)",
  );
  return lines.join("\n");
}

export function registerInfosoud(server: McpServer): void {
  server.registerTool(
    "infosoud_get_case",
    {
      title: "infoSoud: the course of a Czech court case — právní moc, appeals, hearings",
      description:
        "What became of a case: the record infosoud.gov.cz (Ministry of Justice) keeps for ONE spisová značka at ONE court — the state of the case, whether and when it became final (právní moc), each decision with its result, every opravný prostředek (odvolání, dovolání, stížnost) with when it was filed and how it ended or that it is still pending, the značka under which the higher court deals with it, hearings ahead, and the whole „Průběh řízení“ table of dated events as the site shows it. Use it before relying on an okresní, krajský or vrchní soud decision (is it final? was it appealed, changed, set aside?) and to follow a case up to the Nejvyšší soud: each higher court's značka comes with the next call. Covers okresní, krajské and vrchní soudy and the Nejvyšší soud; NOT the Nejvyšší správní soud, the Ústavní soud or insolvency. It needs the značka AND the court (no search by party or subject; a Nejvyšší soud značka — Cdo, Odo, Tdo, Tz, NSČR, ICdo, Ncu — needs no court). No decision texts: those are in caselaw_get_decision. Data are the courts' nightly export, informative only.",
      inputSchema: z.object({
        case_number: z
          .string()
          .min(3)
          .max(80)
          .describe("Spisová značka of the case at that court: '16 C 220/2020', '28 Co 207/2021', '21 Cdo 1000/2023'. A číslo jednací works too ('74 Cm 72/2020-166' — the číslo listu is dropped)."),
        court: z
          .string()
          .max(120)
          .optional()
          .describe(
            "The court the značka belongs to: its name as the decision writes it ('Okresní soud v Břeclavi', 'Obvodní soud pro Prahu 5', 'Krajský soud v Brně', 'Vrchní soud v Praze'), the court code of a justice_search hit ('OSBV', 'KSBR', 'MSPH'), or an infoSoud code from an earlier answer ('KSJIMBM', 'NS'). A pobočka is looked up under its main court. May be omitted only for a Nejvyšší soud značka.",
          ),
        full: lenientBool(false).describe(
          `false (default): the table of all events, with details read for the start of the case, the decisions, the filed remedies and the hearings ahead. true: details of every event (up to ${DETAILS_FULL}) — hearing rooms and results, where the file was sent and why.`,
        ),
      }),
      outputSchema: z.object({
        case_number: z.string(),
        court: z.string(),
        court_code: z.string(),
        state: z.string().optional(),
        legal_force: z.array(z.string()),
        remedies_filed: z.number(),
        remedies_resolved: z.number(),
        elsewhere: z.array(z.object({ case_number: z.string(), court: z.string(), court_code: z.string() })),
        events: z.number(),
        valid_at: z.string().optional(),
        url: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ case_number, court, full }) => {
      try {
        const record = await getInfosoudCase({ caseNumber: case_number, court, full });
        const summary = summarize(record);
        return {
          content: [{ type: "text", text: infosoudCaseText(record, summary) }],
          structuredContent: {
            case_number: record.caseNumber,
            court: record.court,
            court_code: record.courtCode,
            ...(record.state ? { state: record.state } : {}),
            legal_force: summary.legalForce,
            remedies_filed: summary.remediesFiled,
            remedies_resolved: summary.remediesResolved,
            elsewhere: summary.elsewhere.map((item) => ({ case_number: item.caseNumber, court: item.court, court_code: item.courtCode })),
            events: record.events.length,
            ...(record.validAt ? { valid_at: record.validAt } : {}),
            url: record.url,
          },
        };
      } catch (error) {
        return fail(error);
      }
    },
  );
}
