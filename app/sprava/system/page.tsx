import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/src/admin/server";
import { UPSTREAM_DAYS, systemSnapshot, type SystemSnapshot, type UpstreamRow } from "@/src/admin/system";
import { loadDailyLimit, type LoadedDailyLimit } from "@/src/admin/daily-limit";
import { DEFAULT_DAILY_CALL_LIMIT } from "@/src/mcp/daily-limit";
import { GUIDANCE_MAX_AGE_HOURS } from "@/src/mcp/health";
import { GUIDANCE_SOURCE_NAMES } from "@/src/mcp/tools/guidance";
import { formatCount, plural } from "@/app/_zdroje/format";
import { AdminTabs } from "../_tabs";
import { DailyLimitField } from "./limit-field";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Systém – Správa – Dawmain", robots: { index: false, follow: false } };

/**
 * The Systém tab of the admin area: how long this web process has been up,
 * what it runs on, how big the databases are, what the case-law mirror holds,
 * how the weekly reading of the guidance sources ended and when the regular
 * jobs last ran (src/admin/system.ts). Read on every
 * visit. The one thing set here is the daily limit of tool calls per
 * account (src/mcp/daily-limit.ts) — a figure only admins ever see. Admins
 * only — anyone else gets the same 404 as a page that does not exist.
 */

const COURTS: Array<{ id: string; label: string }> = [
  { id: "ns", label: "Nejvyšší soud" },
  { id: "nss", label: "Nejvyšší správní soud" },
  { id: "us", label: "Ústavní soud" },
  { id: "justice", label: "Obecné soudy" },
];

function bytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1).replace(".", ",")} GB`;
  return `${formatCount(Math.round(n / 1024 ** 2))} MB`;
}

function when(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("cs-CZ", { timeZone: "Europe/Prague", dateStyle: "medium", timeStyle: "short" });
}

function day(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" });
}

/** "12 dní 4 h", "3 h 12 min", "8 min". */
function duration(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} ${plural(d, "den", "dny", "dní")} ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

export default async function AdminSystemPage() {
  const me = await requireAdmin();
  if (!me) notFound();
  const [data, limit] = await Promise.all([systemSnapshot(), loadDailyLimit()]);

  return (
    <div className="adm">
      <Link href="/" className="back">
        ← Hlavní stránka
      </Link>
      <header className="adm-head">
        <h1>Správa</h1>
        <p className="muted">Stav serveru, databází a pravidelných úloh.</p>
      </header>
      <AdminTabs active="system" />
      <System data={data} />
      <Limits limit={limit} />
    </div>
  );
}

function System({ data }: { data: SystemSnapshot }) {
  const { server, disk, files, mirror } = data;
  const mirrorBytes = typeof mirror.status?.databaseBytes === "number" ? mirror.status.databaseBytes : null;
  const sources = mirror.status?.sources ?? [];
  const decisions = COURTS.reduce((n, c) => n + (sources.find((s) => s.source === c.id)?.decisions ?? 0), 0);
  const total = (mirrorBytes ?? 0) + (files?.dbBytes ?? 0);
  const biggest = Math.max(1, mirrorBytes ?? 0, files?.dbBytes ?? 0);
  const lastMirrorRun = sources
    .map((s) => s.lastSync?.completeAt ?? s.lastRun?.finishedAt ?? null)
    .filter((t): t is string => !!t)
    .sort()
    .at(-1);
  const mirrorErrors = sources.filter((s) => (s.lastSync ?? s.lastRun)?.error);
  const guidance = mirror.status?.guidance ?? null;
  const guidanceStates = (guidance ?? []).map((g) => guidanceState(g.lastRun, mirror.status?.asOf ?? data.server.startedAt));
  const guidanceDown = guidanceStates.filter((s) => s.state === "down").length;
  const lastGuidanceRun = (guidance ?? [])
    .map((g) => g.lastRun?.finishedAt ?? null)
    .filter((t): t is string => !!t)
    .sort()
    .at(-1);

  return (
    <>
      <section className="adm-summary adm-summary-3" aria-label="Přehled">
        <Stat label="Online" value={duration(server.uptimeSec)} note={`od ${when(server.startedAt)}`} dot />
        <Stat
          label="Databáze celkem"
          value={mirrorBytes !== null || files ? bytes(total) : "—"}
          note={mirrorBytes !== null && files ? "zrcadlo judikatury a Vlastní soubory" : mirrorBytes !== null ? "zrcadlo judikatury" : files ? "Vlastní soubory" : "nedostupné"}
        />
        <Stat label="Volné místo na disku" value={disk ? bytes(disk.freeBytes) : "—"} note={disk ? `z ${bytes(disk.totalBytes)}` : "nezjištěno"} />
      </section>

      <div className="adm-grid adm-grid-even">
        <section className="adm-panel" aria-label="Server">
          <div className="adm-panel-head">
            <h2>Server</h2>
          </div>
          <dl className="adm-kv">
            <dt>Stav</dt>
            <dd>
              <span className="adm-state" data-state="ok">
                Běží
              </span>
            </dd>
            <dt>Běží od</dt>
            <dd>
              {when(server.startedAt)} ({duration(server.uptimeSec)})
            </dd>
            <dt>Nasazená verze</dt>
            <dd>{server.commit ? <code>{server.commit}</code> : "—"}</dd>
            <dt>Prostředí</dt>
            <dd>
              {server.environment}
              {server.region ? `, ${server.region}` : ""}
            </dd>
            <dt>Hostitel</dt>
            <dd>{server.hostname}</dd>
            <dt>Node.js</dt>
            <dd>
              <code>{server.node}</code>
            </dd>
            <dt>Paměť procesu</dt>
            <dd>
              {bytes(server.rssBytes)} z {bytes(server.totalMemBytes)}
            </dd>
            <dt>Zátěž CPU</dt>
            <dd>
              {server.load15.toFixed(2).replace(".", ",")} (průměr 15 min, {server.cpus} {plural(server.cpus, "jádro", "jádra", "jader")})
            </dd>
          </dl>
        </section>

        <section className="adm-panel" aria-label="Databáze">
          <div className="adm-panel-head">
            <h2>Databáze</h2>
          </div>
          <div className="adm-dbs">
            <DbRow
              name="Zrcadlo judikatury"
              size={mirrorBytes}
              share={(mirrorBytes ?? 0) / biggest}
              note={mirror.problem ?? `NS, NSS, ÚS a obecné soudy, ${formatCount(decisions)} rozhodnutí`}
            />
            <DbRow
              name="Vlastní soubory"
              size={files?.dbBytes ?? null}
              share={(files?.dbBytes ?? 0) / biggest}
              note={
                files
                  ? `${formatCount(files.libraries)} ${plural(files.libraries, "knihovna", "knihovny", "knihoven")}, ${formatCount(files.documents)} dokumentů, ${formatCount(files.pages)} stran, i texty webu`
                  : "Databáze není dostupná (nebo není nastavená)."
              }
            />
          </div>
        </section>
      </div>

      <section className="adm-panel" aria-label="Zrcadlo judikatury">
        <div className="adm-panel-head">
          <h2>Zrcadlo judikatury</h2>
          {mirror.status ? <span className="adm-count">stav k {when(mirror.status.asOf)}</span> : null}
        </div>
        {mirror.problem ? (
          <p className="adm-empty">{mirror.problem}</p>
        ) : (
          <div className="adm-table-wrap">
            <table className="adm-table adm-table-static">
              <thead>
                <tr>
                  <th>Soud</th>
                  <th className="r">Rozhodnutí</th>
                  <th>Nejnovější rozhodnutí</th>
                  <th>Poslední aktualizace</th>
                </tr>
              </thead>
              <tbody>
                {COURTS.map((c) => {
                  const s = sources.find((x) => x.source === c.id);
                  const syncError = (s?.lastSync ?? s?.lastRun)?.error;
                  return (
                    <tr key={c.id}>
                      <td>{c.label}</td>
                      <td className="r adm-mono">{s ? formatCount(s.decisions ?? 0) : "—"}</td>
                      <td className="adm-dim">{day(s?.newestDecidedOn)}</td>
                      <td className="adm-dim">
                        {when(s?.lastSync?.completeAt ?? s?.lastRun?.finishedAt)}
                        {syncError ? <span className="zd-error">, {syncError}</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {mirror.problem ? null : (
        <section className="adm-panel" aria-label="Metodiky a stanoviska">
          <div className="adm-panel-head">
            <h2>Metodiky a stanoviska</h2>
            <span className="adm-count">čtou se jednou týdně</span>
          </div>
          {guidance === null ? (
            <p className="adm-empty">Zrcadlo stav metodik nehlásí (běží starší verze API).</p>
          ) : (
            <div className="adm-table-wrap">
              <table className="adm-table adm-table-static">
                <thead>
                  <tr>
                    <th>Úřad</th>
                    <th className="r">Dokumentů</th>
                    <th>Poslední čtení</th>
                    <th className="r" title="Dokumenty, které se při posledním čtení změnily nebo přibyly">Změněno</th>
                    <th>Stav</th>
                  </tr>
                </thead>
                <tbody>
                  {guidance.map((g, i) => {
                    const s = guidanceStates[i];
                    return (
                      <tr key={g.source}>
                        <td>{(GUIDANCE_SOURCE_NAMES as Record<string, string>)[g.source] ?? g.source}</td>
                        <td className="r adm-mono">{formatCount(g.docs ?? 0)}</td>
                        <td className="adm-dim">{when(g.lastRun?.finishedAt)}</td>
                        <td className="r adm-mono">{g.lastRun ? formatCount(g.lastRun.changed ?? 0) : "—"}</td>
                        <td>
                          <span className="adm-state" data-state={s.state}>
                            {s.label}
                          </span>
                          {s.detail ? <span className={s.state === "down" ? "zd-error" : "adm-dim"}>, {s.detail}</span> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className="adm-note">
            Chyba znamená, že se zdroj nepodařilo přečíst, nebo že z něj naráz zmizela velká část dokumentů a nic se proto neoznačilo. Stejný
            stav hlásí <code>/api/status/health</code> (položky <code>guidance:…</code>).
          </p>
        </section>
      )}

      <Upstream rows={data.upstream} />

      <section className="adm-panel" aria-label="Pravidelné úlohy">
        <div className="adm-panel-head">
          <h2>Pravidelné úlohy</h2>
        </div>
        <div className="adm-table-wrap">
          <table className="adm-table adm-table-static">
            <thead>
              <tr>
                <th>Úloha</th>
                <th>Stav</th>
                <th>Poslední běh</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Web</td>
                <td>
                  <span className="adm-state" data-state="ok">
                    běží
                  </span>
                </td>
                <td className="adm-dim">—</td>
              </tr>
              <tr>
                <td>Cron (pojistky, úklid, kontrola zdrojů)</td>
                <td>
                  <span className="adm-state" data-state={files?.cronAt ? "ok" : "idle"}>
                    {files?.cronAt ? "v pořádku" : "nezjištěno"}
                  </span>
                </td>
                <td className="adm-dim">{when(files?.cronAt)}</td>
              </tr>
              <tr>
                <td>Aktualizace zrcadla judikatury</td>
                <td>
                  <span className="adm-state" data-state={mirrorErrors.length ? "down" : lastMirrorRun ? "ok" : "idle"}>
                    {mirrorErrors.length ? `chyba (${mirrorErrors.length})` : lastMirrorRun ? "v pořádku" : "nezjištěno"}
                  </span>
                </td>
                <td className="adm-dim">{when(lastMirrorRun)}</td>
              </tr>
              <tr>
                <td>Aktualizace metodik a stanovisek (týdně)</td>
                <td>
                  <span className="adm-state" data-state={guidanceDown ? "down" : lastGuidanceRun ? "ok" : "idle"}>
                    {guidanceDown ? `chyba (${guidanceDown})` : lastGuidanceRun ? "v pořádku" : "nezjištěno"}
                  </span>
                </td>
                <td className="adm-dim">{when(lastGuidanceRun)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

type GuidanceRun = NonNullable<NonNullable<NonNullable<SystemSnapshot["mirror"]["status"]>["guidance"]>[number]["lastRun"]>;

/** How one guidance source's last weekly reading ended, in the words of the table. The same rule as the health check's. */
function guidanceState(run: GuidanceRun | null | undefined, nowIso: string): { state: "ok" | "down" | "idle"; label: string; detail: string | null } {
  if (!run?.finishedAt) return { state: "idle", label: "zatím nečteno", detail: null };
  if (run.error) return { state: "down", label: "chyba", detail: run.error };
  const ageHours = (Date.parse(nowIso) - Date.parse(run.finishedAt)) / 3_600_000;
  if (ageHours > GUIDANCE_MAX_AGE_HOURS) return { state: "down", label: "zastaralé", detail: `poslední čtení před ${Math.floor(ageHours / 24)} dny` };
  const failed = run.failed ?? 0;
  const detail = failed ? `u ${formatCount(failed)} ${plural(failed, "dokumentu", "dokumentů", "dokumentů")} se nepodařilo přečíst všechno` : null;
  return { state: "ok", label: "v pořádku", detail };
}

function ms(n: number | null): string {
  if (n === null) return "—";
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(".", ",")} s` : `${formatCount(n)} ms`;
}

/** How the live sources answered: the numbers to tune the per-source limits (src/sources/shared/limits.ts) by. */
function Upstream({ rows }: { rows: UpstreamRow[] | null }) {
  return (
    <section className="adm-panel" aria-label="Živé zdroje">
      <div className="adm-panel-head">
        <h2>Živé zdroje</h2>
        <span className="adm-count">posledních {UPSTREAM_DAYS} dní</span>
      </div>
      {rows === null ? (
        <p className="adm-empty">Databáze Vlastních souborů není dostupná, statistiky se nedají načíst.</p>
      ) : rows.length === 0 ? (
        <p className="adm-empty">Zatím žádné dotazy na živé zdroje (zapisuje se jednou za minutu).</p>
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table adm-table-static">
            <thead>
              <tr>
                <th>Zdroj</th>
                <th className="r" title="Kolik dotazů na zdroj smí být otevřených najednou; za tečkou nejmenší rozestup mezi začátky dvou dotazů">Limit</th>
                <th className="r" title="Nejvíc dotazů otevřených najednou">Max. souběžně</th>
                <th className="r">Dotazů</th>
                <th className="r" title="Zdroj nás odmítl: HTTP 429 (příliš mnoho dotazů) a 403 (zakázáno)">429 / 403</th>
                <th className="r" title="HTTP 5xx, vypršený čas, chyba spojení">5xx / čas / síť</th>
                <th className="r" title="Průměrná odezva; 95 % dotazů doběhlo pod hranici">Průměr / p95</th>
                <th className="r" title="Dotazy, které čekaly na volný slot, a průměrné čekání">Ve frontě</th>
                <th className="r" title="Fronta se nepohnula 20 s, dotaz jsme vůbec neposlali">Odmítnuto námi</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const refused = r.http429 + r.http403;
                return (
                  <tr key={r.source}>
                    <td>
                      {r.source}
                      {r.lastRefusalDay ? <span className="zd-error">, naposledy odmítl {day(r.lastRefusalDay)}</span> : null}
                    </td>
                    <td className="r adm-mono">
                      {r.limit ?? "—"}
                      {r.minIntervalMs ? <span className="adm-dim"> / {r.minIntervalMs} ms</span> : null}
                    </td>
                    <td className="r adm-mono">{formatCount(r.maxInflight)}</td>
                    <td className="r adm-mono">{formatCount(r.requests)}</td>
                    <td className={`r adm-mono${refused ? " zd-error" : ""}`}>
                      {formatCount(r.http429)} / {formatCount(r.http403)}
                    </td>
                    <td className="r adm-mono">
                      {formatCount(r.http5xx)} / {formatCount(r.timeouts)} / {formatCount(r.network)}
                    </td>
                    <td className="r adm-mono">
                      {ms(r.avgMs)} / {r.p95UnderMs === null ? (r.requests ? "> 10 s" : "—") : `< ${ms(r.p95UnderMs)}`}
                    </td>
                    <td className="r adm-mono">
                      {formatCount(r.queued)}
                      {r.queued ? <span className="adm-dim"> / {ms(r.avgQueueMs)}</span> : null}
                    </td>
                    <td className={`r adm-mono${r.busy ? " zd-error" : ""}`}>{formatCount(r.busy)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="adm-note">
        Jen počty ze skutečného provozu, žádné dotazy navíc. „Max. souběžně“ ukazuje, kolik dotazů zdroj dostal najednou, a 429 / 403, jestli
        se někdy bránil. Limit má zatím jen e-Sbírka (počet otevřených dotazů a rozestup mezi nimi); nastavuje se v kódu (
        <code>src/sources/shared/limits.ts</code>).
      </p>
    </section>
  );
}

function Limits({ limit }: { limit: LoadedDailyLimit }) {
  return (
    <section className="adm-panel" aria-label="Omezení">
      <div className="adm-panel-head">
        <h2>Omezení</h2>
      </div>
      <DailyLimitField own={limit.own} defaultLimit={DEFAULT_DAILY_CALL_LIMIT} available={limit.available} />
      <p className="adm-note">
        Nejvyšší počet volání nástrojů, který jeden účet za den provede (den se počítá v UTC, všechny nástroje dohromady kromě dawmain_ping a
        dawmain_guide). Sdíleného přístupového kódu se limit netýká. Uživatelům se číslo nikde neukazuje; po vyčerpání dostanou jen odmítnutí do
        dalšího dne.
      </p>
    </section>
  );
}

function Stat({ label, value, note, dot = false }: { label: string; value: string; note: string; dot?: boolean }) {
  return (
    <div className="adm-stat">
      <div className="adm-stat-label">
        {dot ? <span className="adm-dot" aria-hidden="true" /> : null}
        {label}
      </div>
      <div className="adm-stat-value">{value}</div>
      <div className="adm-stat-note">{note}</div>
    </div>
  );
}

function DbRow({ name, size, share, note }: { name: string; size: number | null; share: number; note: string }) {
  return (
    <div className="adm-db">
      <b>{name}</b>
      <span className="adm-db-size">{size === null ? "—" : bytes(size)}</span>
      <span className="adm-bar" aria-hidden="true">
        <i style={{ width: `${Math.max(1, Math.min(100, share * 100))}%` }} />
      </span>
      <span className="adm-db-note">{note}</span>
    </div>
  );
}
