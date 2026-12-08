import { z } from "zod";
import { OUTCOME_CODES } from "@/src/mirror/outcome";

/**
 * Who decided a case and how it came out — two filters of the court search
 * tools (ns_search, nss_search, us_search, justice_search) that only the
 * mirror can answer: it reads the judges from the záhlaví, the signature and
 * the courts' metadata (src/mirror/judges.ts) and the outcome from the výrok
 * (src/mirror/outcome.ts). The live courts would ignore them and answer
 * unfiltered, so a call that sets one is never handed to them (./index.ts).
 */
export const MIRROR_ONLY = ["judge", "judge_role", "outcome"] as const;

export const decidedParams = {
  judge: z
    .string()
    .optional()
    .describe(
      "A judge who decided it, by surname or full name ('Šimíček', 'Vojtěch Šimíček') — in any seat: předseda senátu, soudce zpravodaj, člen senátu, samosoudce. Works without a query too (their decisions, newest first). Namesakes are not told apart. Answered from the Dawmain mirror only.",
    ),
  judge_role: z
    .enum(["predseda", "zpravodaj", "samosoudce"])
    .optional()
    .describe(
      "With judge: only the decisions where they presided (predseda), sat alone (samosoudce) or were the soudce zpravodaj (zpravodaj). The zpravodaj is known only where the decision names one — NSS from 2011, nine in ten ÚS decisions from 2015 and half or fewer of the older ones, never at NS or the obecné soudy — so leave the role out to find the judge in any seat.",
    ),
  outcome: z
    .array(z.enum(OUTCOME_CODES))
    .max(5)
    .optional()
    .describe(
      "How it came out, read from the výrok — any of: vyhoveno (the claim or petition succeeded at least in part; an ÚS nález finding a violation), zamitnuto (dismissed on the merits), odmitnuto (rejected without the merits), zastaveno (proceedings discontinued), potvrzeno / zmeneno / zruseno (the contested decision upheld / changed / set aside), vina, zprosteni, jine (procedural or none of these). A decision has every outcome its výroky state. Works without a query too. Every hit names its outcome. Answered from the Dawmain mirror only.",
    ),
};

/** The filters of decidedParams a call sets. Pure. */
export function mirrorOnlySet(args: unknown): string[] {
  const given = (args ?? {}) as Record<string, unknown>;
  return MIRROR_ONLY.filter((key) => {
    const value = given[key];
    return typeof value === "string" ? value.trim() !== "" : Array.isArray(value) ? value.length > 0 : false;
  });
}

/** What a call hears when it filters by judge or outcome and the mirror cannot answer it. Pure. */
export function mirrorOnlyRefusal(keys: string[], reason: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return {
    content: [
      {
        type: "text",
        text: `${keys.join(", ")}: answered from the Dawmain case-law mirror only, and the mirror did not answer this call (${reason}). The court's own search cannot filter by ${keys.includes("outcome") && keys.length === 1 ? "the outcome" : keys.includes("outcome") ? "the judge or the outcome" : "the judge"} — it was not asked, so nothing unfiltered is returned. Try again shortly, or drop ${keys.length === 1 ? "the filter" : "these filters"} and screen the hits yourself (each decision read through caselaw_get_decision names its judges and its outcome).`,
      },
    ],
    isError: true,
  };
}
