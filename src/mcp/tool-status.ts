/**
 * What ChatGPT shows the user while a tool runs and after it finished.
 *
 * ChatGPT reads two keys from a tool descriptor's `_meta`,
 * `openai/toolInvocation/invoking` and `openai/toolInvocation/invoked`
 * (developers.openai.com/plugins/reference: "Short status text while the tool
 * runs" / "after the tool completes", at most 64 characters each). Without
 * them a research of twenty calls shows the user nothing that says which
 * database is being read — and an answer whose sources panel then lists only
 * what ChatGPT's own web search opened looks as if Dawmain had not been used
 * at all (12/2026).
 *
 * In Czech, like the rest of what the user sees of Dawmain. The descriptor is
 * static, so the text cannot follow the locale of one conversation. The
 * "invoked" line is shown after a failed call too, so it says the step is
 * over, never that it succeeded with a result ("prohledáno", not "nalezeno").
 *
 * Added at the registration boundary (textOnly in ./tools/index.ts) and only
 * in the ChatGPT style: every other client ignores the keys, and Claude's
 * tool list stays exactly what its directory review saw. A test pins the list
 * to the registered tools, so a new tool cannot ship without its two lines
 * (dawmain_guide keeps its own until ChatGPT's list drops it, ./guide-hint.ts).
 */

export const STATUS_MAX_CHARS = 64;

/** Every line says whose step it is: a research mixes Dawmain's calls with ChatGPT's own (12/2026). */
export const STATUS_PREFIX = "Dawmain: ";

/** Tool name → [while it runs, after it finished]. */
export const TOOL_STATUS: Readonly<Record<string, readonly [invoking: string, invoked: string]>> = {
  dawmain_guide: ["Načítám návod k rešerši…", "Návod k rešerši načten"],
  dawmain_ping: ["Ověřuji spojení s Dawmainem…", "Kontrola spojení dokončena"],
  dawmain_probe_sources: ["Ověřuji dostupnost databází…", "Kontrola databází dokončena"],

  caselaw_search: ["Hledám v judikatuře…", "Judikatura prohledána"],
  caselaw_get_decision: ["Čtu text rozhodnutí…", "Čtení rozhodnutí dokončeno"],
  caselaw_citations: ["Prověřuji citace rozhodnutí…", "Citace rozhodnutí prověřeny"],
  ns_search: ["Hledám v rozhodnutích Nejvyššího soudu…", "Nejvyšší soud prohledán"],
  nss_search: ["Hledám v rozhodnutích Nejvyššího správního soudu…", "Nejvyšší správní soud prohledán"],
  us_search: ["Hledám v NALUSu Ústavního soudu…", "NALUS Ústavního soudu prohledán"],
  justice_search: ["Hledám v rozhodnutích obecných soudů…", "Obecné soudy prohledány"],
  infosoud_get_case: ["Zjišťuji průběh řízení v infoSoudu…", "Dotaz na infoSoud dokončen"],

  sdeu_search: ["Hledám v judikatuře Soudního dvora EU…", "Judikatura Soudního dvora EU prohledána"],
  sdeu_get_document: ["Čtu rozhodnutí Soudního dvora EU…", "Čtení rozhodnutí SDEU dokončeno"],

  esbirka_search: ["Hledám předpis v e-Sbírce…", "e-Sbírka prohledána"],
  esbirka_get_act: ["Načítám předpis a jeho znění z e-Sbírky…", "Načtení předpisu z e-Sbírky dokončeno"],
  esbirka_get_text: ["Čtu znění předpisu v e-Sbírce…", "Čtení předpisu z e-Sbírky dokončeno"],

  eurlex_search: ["Hledám v unijním právu na EUR-Lexu…", "EUR-Lex prohledán"],
  eurlex_get_document: ["Čtu dokument z EUR-Lexu…", "Čtení dokumentu z EUR-Lexu dokončeno"],
  eurlex_get_history: ["Načítám legislativní historii z EUR-Lexu…", "Načtení legislativní historie dokončeno"],

  psp_search: ["Hledám sněmovní tisky…", "Sněmovní tisky prohledány"],
  psp_get_tisk: ["Načítám sněmovní tisk a jeho projednávání…", "Načtení sněmovního tisku dokončeno"],
  psp_get_text: ["Čtu text sněmovního tisku…", "Čtení sněmovního tisku dokončeno"],
  odok_search: ["Hledám vládní legislativní materiály v ODoku…", "ODok prohledán"],
  odok_get_material: ["Načítám materiál z ODoku…", "Načtení materiálu z ODoku dokončeno"],

  sk_predpis_search: ["Hledám slovenský předpis na Slov-Lexu…", "Slov-Lex prohledán"],
  sk_predpis_get_act: ["Načítám slovenský předpis ze Slov-Lexu…", "Načtení slovenského předpisu dokončeno"],
  sk_predpis_get_text: ["Čtu znění slovenského předpisu…", "Čtení slovenského předpisu dokončeno"],
  sk_lp_search: ["Hledám slovenské legislativní procesy…", "Slovenské legislativní procesy prohledány"],
  sk_lp_get_process: ["Načítám slovenský legislativní proces…", "Načtení legislativního procesu dokončeno"],
  sk_lp_get_text: ["Čtu dokument ze slovenského legislativního procesu…", "Čtení dokumentu z legislativního procesu dokončeno"],
  sk_judikatura_search: ["Hledám ve slovenské judikatuře…", "Slovenská judikatura prohledána"],
  sk_judikatura_get_decision: ["Čtu slovenské rozhodnutí…", "Čtení slovenského rozhodnutí dokončeno"],

  doctrine_search: ["Hledám v odborné literatuře…", "Odborná literatura prohledána"],
  doctrine_get_record: ["Načítám záznam o publikaci…", "Načtení záznamu o publikaci dokončeno"],

  guidance_search: ["Hledám v metodikách a stanoviscích úřadů…", "Metodiky a stanoviska prohledány"],
  guidance_get_document: ["Čtu metodiku nebo stanovisko…", "Čtení metodiky dokončeno"],

  files_search: ["Hledám ve vašich vlastních souborech…", "Vlastní soubory prohledány"],
  files_get_document: ["Čtu váš dokument…", "Čtení vašeho dokumentu dokončeno"],
  files_list: ["Načítám vaše knihovny a dokumenty…", "Načtení knihoven a dokumentů dokončeno"],

  zotero_search: ["Hledám ve vaší knihovně Zotero…", "Knihovna Zotero prohledána"],
  zotero_get_item: ["Načítám položku ze Zotera…", "Načtení položky ze Zotera dokončeno"],
  zotero_get_text: ["Čtu přílohu ze Zotera…", "Čtení přílohy ze Zotera dokončeno"],
  zotero_cite: ["Připravuji citace ze Zotera…", "Příprava citací ze Zotera dokončena"],
  zotero_list: ["Načítám přehled vaší knihovny Zotero…", "Načtení přehledu knihovny Zotero dokončeno"],
  zotero_save: ["Ukládám položku do Zotera…", "Ukládání do Zotera dokončeno"],
};

/** The config with the two status lines in its `_meta`; a tool without lines is returned as it is. Pure. */
export function withInvocationStatus<T extends { _meta?: unknown }>(name: string, config: T): T {
  const status = TOOL_STATUS[name];
  if (!status) return config;
  return {
    ...config,
    _meta: {
      ...((config._meta ?? {}) as Record<string, unknown>),
      "openai/toolInvocation/invoking": STATUS_PREFIX + status[0],
      "openai/toolInvocation/invoked": STATUS_PREFIX + status[1],
    },
  };
}
