# Proxmox: zrcadlo judikatury (v1)

Runbook domácího serveru podle [v1-plan.md](v1-plan.md). Hesla tady nejsou:
leží jen v `/etc/mirror/env` a `/root/.pgpass` na LXC `app` (práva 600).

## Hostitel

- Proxmox VE 9.2 na Dell Latitude 5310, `192.168.0.50`, z Macu `ssh pve`.
- `vmbr0`: LAN `192.168.0.0/24`, brána `192.168.0.1`.
- `vmbr1`: vnitřní síť `10.10.10.0/24` bez fyzického portu (hostitel
  `10.10.10.1`). Přidáno do `/etc/network/interfaces` 24. 10. 2026, záloha
  původního souboru `/etc/network/interfaces.bak-2026-10-24`, aplikováno
  `ifreload -a`.
- Úložiště kontejnerů `local-lvm` (thin pool 141 GB). Disky `pg` a `app`
  (120 + 20 GB) ho alokují skoro celý; skutečně se spotřebuje jen zapsané
  místo, ale zaplnění poolu poškodí data — sleduj `lvs` (Data%).

## Kontejnery

Oba Debian 13, neprivilegované, `nesting=1`, start po bootu, časová zóna
`Europe/Prague` (systemd timery). Postgres sám běží v UTC; časy jsou
`timestamptz`, převádí se až při zobrazení.

| CT | Jméno | RAM / vCPU / disk | LAN (`eth0`) | Vnitřní (`eth1`) |
| --- | --- | --- | --- | --- |
| 101 | `pg` | 8 GB / 4 / 120 GB | 192.168.0.51 (jen apt) | 10.10.10.2 |
| 102 | `app` | 4 GB / 4 / 20 GB | 192.168.0.52 (API) | 10.10.10.3 |
| 103 | `web` | 3 GB / 4 / 12 GB | 192.168.0.53 (web, testy) | 10.10.10.4 |

```bash
ssh pve pct exec 101 -- bash      # shell v pg
ssh pve pct exec 102 -- bash      # shell v app
```

## PostgreSQL 17 (`pg`)

- Balíček `postgresql-17` z Debianu 13, cluster `17/main`.
- `/etc/postgresql/17/main/conf.d/mirror.conf`: `listen_addresses =
  'localhost,10.10.10.2'` (z LAN nedostupný), `shared_buffers` 2 GB,
  `effective_cache_size` 6 GB, `work_mem` 32 MB, `maintenance_work_mem` 1 GB,
  `random_page_cost` 1.1, `default_toast_compression = lz4`, `jit = off`.
- `pg_hba.conf`: `host mirror mirror_owner,mirror_writer,mirror_reader
  10.10.10.3/32 scram-sha-256` — jen z `app`.
- Databáze `mirror` (UTF8, `C.UTF-8`), vlastník `mirror_owner`; rozšíření
  `pg_trgm`. `CONNECT` mají jen tři role `mirror_*`, do `public` nesmí
  zapisovat nikdo kromě vlastníka.

| Role | K čemu | Práva |
| --- | --- | --- |
| `mirror_owner` | migrace | vlastník databáze a schématu `mirror` |
| `mirror_writer` | crawler | čtení a zápis všech tabulek `mirror` |
| `mirror_reader` | API | jen čtení |

Nová hesla (např. po úniku): na hostiteli `openssl rand -hex 24`, v `pg`
`ALTER ROLE … PASSWORD '…'` a totéž přepsat v `/etc/mirror/env` a
`/root/.pgpass` na `app`.

## Aplikace (`app`)

- `/etc/mirror/env`: `MIRROR_OWNER_URL`, `MIRROR_WRITER_URL`,
  `MIRROR_READER_URL` (+ `PGHOST`, `PGPORT`, `PGDATABASE`).
- `/root/.pgpass`: tytéž tři role pro `psql -h 10.10.10.2 -U <role> -d mirror`.
- Repo v `/opt/dawmain` (větev `main`), Node 22,
  aktualizace jen `git pull` + `npm ci`.

## Migrace

Před každou migrací snapshot `pg`:

```bash
ssh pve pct snapshot 101 pre-<migrace> --description "před <migrace>"
ssh pve pct exec 102 -- bash -c 'cd /opt/dawmain && npx tsx scripts/mirror.ts migrate --dry-run'
ssh pve pct exec 102 -- bash -c 'cd /opt/dawmain && npx tsx scripts/mirror.ts migrate'
```

Návrat: `pct rollback 101 pre-<migrace>` (zahodí vše zapsané po snapshotu).

## Cloudflare Tunnel (veřejný přístup k API)

- `cloudflared` (balíček z pkg.cloudflare.com) v `app`, služba `cloudflared`,
  konfigurace `/etc/cloudflared/config.yml`, tunel `dawmain-databaze`
  (id `15254ebe-679c-44bb-b460-43b938865323`), přihlašovací soubor tunelu
  v `/etc/cloudflared/` (600).
- Ingress: jen `dawmain-databaze.davidzavada.cz` → `http://192.168.0.52:8080`
  (API); vše ostatní 404. Postgres ani Proxmox tunelem nevedou. Spojení jde
  jen ven, na routeru není otevřený žádný port.
- Ochrana: Cloudflare Access (aplikace `dawmain-databaze`, politika Service
  Auth se servisním tokenem `dawmain-vercel`) + bearer token API.
  Klient posílá `CF-Access-Client-Id`, `CF-Access-Client-Secret` a
  `Authorization: Bearer …`.
- Kontrola: `cloudflared tunnel --config /etc/cloudflared/config.yml ingress validate`,
  `journalctl -u cloudflared`.

## Denní sync (krok 6)

- `mirror-sync.timer` → `mirror-sync.service` každou noc ve 03:30 (čas
  kontejneru Europe/Prague), zmeškaný běh dožene po startu.
- Pro každý zdroj nejdřív splatné řádky `fetch_queue` (běh `retry`), pak
  vše, co zdroj zveřejnil za posledních 7 dní (justice 14) — staženo znovu,
  takže se projeví i opravy u zdroje (běh `sync`). Každý běh je řádek
  `sync_run`; `mirror status` ukazuje poslední.
- Když zdroj některou noc odmítne (NALUS občas vrací 403), další sync okno
  prodlouží o každou zmeškanou noc od posledního celého běhu, nejvýš na 60 dní.
  Delší výpadek dotáhne jen backfill. `/api/status/health` vrací 503
  (`sync:<zdroj>`), až když zdroj není celý stažený přes 60 hodin, tedy po dvou
  zmeškaných nocích; jednu zmeškanou noc ukáže jen jako `failed`. Stejně hlídá
  e-Sbírku, sněmovní tisky a ODok.
- NSS se synchronizuje až po doběhnutí backfillu (sdílí s ním limit NSS).
- `mirror-nss-texts.timer` → `mirror-nss-texts.service` denně ve 13:30: druhý
  průchod frontou NSS (500 rozhodnutí na běh), aby se nedodané texty doplnily
  dvakrát rychleji. NSS při backfillu a začátkem listopadu 2026 vracel u tisíců
  dokumentů (hlavně 2015–2016) prázdnou stránku „N/A“; teď je vrací.
- Ručně: `npx tsx scripts/mirror.ts sync [--source us] [--days 7] [--no-retry]`.

### Metodiky a stanoviska (`guidance_*`)

Dokumenty úřadů, které nejsou rozhodnutí: EDPB, ÚOOÚ, EUIPO Guidelines
(ochranné známky a průmyslové vzory, anglicky a česky), ÚPV, ÚPV SR, NÚKIB
a NBÚ SR. Migrace `0028_guidance.sql`, kód `src/mirror/guidance`.

- `guidance_doc` je dokument s údaji tak, jak je uvádí zdroj (název, typ,
  číslo, datum, stav, témata, jazyk). Nic se nedopočítává.
- `guidance_part` je jeho část: text stránky, přiložený soubor nebo kapitola
  (u EUIPO). Text je v `guidance_part_text` jako DMD (stejný formát jako
  Vlastní zdroje), původní soubor v `guidance_original`.
- Nic se nemaže. Změněný soubor dostane nový řádek a starý `superseded_at`,
  část nebo dokument, které zdroj přestal uvádět, dostanou `gone_at`.
- Zdroj se nečte zbytečně: dokument nebo soubor, jehož značka změny
  (`fingerprint`) se nezměnila, se znovu nestahuje.
- Ručně: `npx tsx scripts/mirror.ts guidance sync [--source edpb,uoou]
  [--limit N] [--dry-run] [--refetch] [--cache DIR] [--offline]
  [--report FILE] [--dump DIR] [--accept-gone]` a `guidance status`. `--cache DIR` ukládá
  stažené odpovědi na disk a příště je čte odtud, `--offline` nečte ze sítě
  vůbec. Každý běh je řádek `guidance_run`.
- Tempo: 1 požadavek za sekundu na zdroj, jde změnit proměnnou
  `MIRROR_GUIDANCE_<ZDROJ>_RPS`.
- `mirror-guidance.timer` → `mirror-guidance.service` v neděli ve 04:30.
- Co se stane, když čtení selže:
  - Stránka jednoho dokumentu neodpoví (404, 500): dokument zůstane uložený
    tak, jak je, běh pokračuje a chybu započítá (`guidance_run.failed`).
    Totéž platí pro soubor, který se nepodařilo stáhnout.
  - Pět nečitelných dokumentů za sebou, nebo chyby u víc než pětiny výpisu
    (a víc než pěti dokumentů): běh skončí s chybou v `guidance_run.error`.
  - Zdroj přestal dokument uvádět: po běhu, který přečetl celý výpis, dostane
    `gone_at`, i když v běhu selhaly jednotlivé soubory. Kdyby naráz mělo
    zmizet víc než pět dokumentů a zároveň víc než pětina zdroje, neoznačí se
    nic a běh skončí s chybou (stejně vypadá změněná stránka s výpisem). Po
    kontrole zdroje to potvrdí `guidance sync --source X --accept-gone`.
- Soubor vyměněný pod stejnou adresou: u EDPB a NBÚ SR je značkou změny
  jen adresa a údaj vedle odkazu. Každý takový soubor se proto jednou za
  čtyři týdny zeptá serveru dotazem HEAD a stáhne se znovu, pokud
  `Last-Modified` je novější než poslední stažení nebo nesedí délka. NÚKIB
  dává u souboru otisk, ÚOOÚ a oba ÚPV se stahují každý týden celé a EUIPO
  má verzi publikace.
- Kde je stav vidět: `/v1/status` zrcadla vrací `guidance` (poslední
  dokončený běh každého zdroje), `/api/status/health` webu hlásí
  `guidance:<zdroj>` a vrací 503, když poslední běh skončil chybou nebo je
  starší než 8 dní, a Správa → Systém má tabulku „Metodiky a stanoviska“
  i s textem chyby a počtem nepřečtených dokumentů.
- Hledání (migrace `0029_guidance_chunk.sql`): `guidance_chunk` drží pasáže
  částí s tsvectorem postaveným v aplikaci (stejně jako Vlastní zdroje),
  `guidance_doc.title_tsv` názvy. `guidance sync` indexuje každý uložený
  dokument sám; `npx tsx scripts/mirror.ts guidance reindex [--force]` doplní
  části, jejichž `indexed_as` neodpovídá verzi indexu nebo otisku textu
  (po změně `INDEX_VERSION` v `src/mirror/guidance/search-index.ts`).
- API zrcadla: `/v1/guidance/search`, `/sources`, `/docs/:id`, `/docs/:id/contents`, `/parts/:id`.
  Dokument s více než 40 částmi (EUIPO Guidelines, asi 2 000 témat na publikaci)
  se nevypisuje po částech: `/contents` vrací jeho obsah a krátkou kapitolu rovnou s textem.
  Nad nimi nástroje MCP `guidance_search` a `guidance_get_document`.

### Předpisy z e-Sbírky (`esb_*`)

Kopie Sbírky zákonů a Sbírky mezinárodních smluv z nočních otevřených dat
e-Sbírky (CC BY 4.0, https://opendata.eselpoint.gov.cz/datove-sady-esbirka/).
Migrace `0030_esbirka.sql`, kód `src/mirror/esbirka`.

- Zdroj jsou čtyři dumpy: `001PravniAktZneni` (všechna znění s daty a odkazy
  na novely a zrušení, 172 MB gz), `003PravniAktZneniFragment` (uzly každého
  znění: pořadí, ELI, citace, 1,2 GB gz), `004PravniAktFragment` (text
  fragmentů v XHTML, 510 MB gz) a `006PravniAktMetadata` (zkrácený název,
  zrušení). Leží v `/srv/mirror-data/esbirka` (asi 2 GB) a stahují se, jen
  když je na serveru novější (`If-Modified-Since`); 003 a 004 jen tehdy,
  když je co načíst. Čtou se proudem, nikdy celé do paměti.
- Tabulky: `esb_act` (předpis, jeho slova pro hledání), `esb_version`
  (znění, `loaded_as` = značka změny, se kterou se načetl text), `esb_link`
  (novely a zrušení), `esb_node` (uzly znění v pořadí textu),
  `esb_fragment` (text sdílený zněními, tsvector s pozicemi), `esb_run`.
  Odhad po prvním načtení: 10–15 GB s indexy.
- Ručně: `npx tsx scripts/mirror.ts esbirka sync [--dir DIR] [--offline]
  [--limit N] [--only sb/2012/89,sb/2020/503] [--accept-gone]`,
  `esbirka status`, `esbirka reindex`. První načtení jde postupně s
  `--limit` (počet znění, jejichž text se načte) a s `--only` na zkoušku.
- `mirror-esbirka.timer` → `mirror-esbirka.service` denně v 6:40. Načte
  znění nová nebo se změněnou značkou. Znění, která z dat zmizí, smaže, ale
  ne víc než 5 % (useknutý dump): pak běh skončí chybou a potvrzuje se
  `--accept-gone`.
- API zrcadla: `/v1/esbirka/acts/:sbírka/:rok/:číslo[?date=]`, `/history`,
  `/fragments?date=&page=`, `/v1/esbirka/search?q=&match=&exclude=&limit=&offset=`.
  Odpovídají ve stejném JSONu jako REST API e-Sbírky (detail, historie,
  fragmenty po 1 000 uzlech, rozšířené vyhledávání), takže nástroje
  `esbirka_*` čtou obojí stejně. Čtou nejdřív zrcadlo; živé API se ptají jen
  na to, co zrcadlo nemá (nové znění, nenačtený text), na hledání s
  předmětným datem a při výpadku, s poznámkou na začátku odpovědi.
  Citace (`uplnaCitace`, `uplnaCitaceSNovelami`) zrcadlo nemá: e-Sbírka v
  nich uvádí vydavatele z číselníku, který v otevřených datech není
  („Zákon České národní rady č. 25/1993 Sb.“). `esbirka_get_act` je proto
  bere jedním voláním živého API, a když API neodpoví, citaci vynechá.
  Hledání řadí jinak než e-Sbírka: nejdřív předpis, který dotaz pojmenovává,
  pak účinné, pak častěji citované v judikatuře, pak novější.
- Stav: `/v1/status` vrací `esbirka` (počty a poslední běh).

### Sněmovní tisky z psp.cz (`psp_*`)

Kopie sněmovních tisků všech volebních období (1993–dosud): katalog z
otevřených dat Sněmovny (https://www.psp.cz/sqw/hp.sqw?k=1303, `tisky.zip`,
asi 4 MB) a k tomu stránky a soubory, které čtou nástroje `psp_*`.
Migrace `0031_psp.sql`, kód `src/mirror/psp`.

- Otevřená data mají jen metadata a průběh projednávání (tabulky `tisky`,
  `tisky_za`, `hist`, číselníky), texty ne. Ty se proto stahují ze stránek
  `historie.sqw?o=&t=`, `tiskt.sqw?O=&CT=&CT1=` a souborů `orig2.sqw?idd=`
  (u `.doc` jeho PDF verze `&pdf=1`), tempem `MIRROR_PSP_RPS` (výchozí
  1 požadavek za sekundu).
- Tabulky: `psp_tisk` (tisk, čísla Sbírky, značka změny `mark` a
  `crawled_as`), `psp_part` (následné tisky 50/1…), `psp_page` (HTML
  stránek tak, jak je psp.cz poslalo, i stav 404), `psp_doc` (soubor:
  formát, počet stran, text, nebo důvod, proč nejde číst), `psp_doc_window`
  (text PDF po 60 stranách), `psp_run`.
- Rozsah (měřeno 2026-12-18 na vzorku 35 tisků): 11 344 tisků (devět řádků
  otevřených dat má období i číslo shodné s jiným; platí pozdější), asi
  6 souborů a 9,5 požadavku na tisk, tedy asi 110 000 požadavků a 1–2 GB
  textu. První načtení trvá několik nocí.
- Ručně (s `NODE_OPTIONS=--conditions=react-server`, převodník PDF je
  server-only): `npx tsx scripts/mirror.ts psp sync [--limit N]
  [--minutes N] [--only 10/50,4/1110] [--cache DIR] [--accept-gone]`,
  `psp status`. `--only` stáhne vybrané tisky na zkoušku.
- `mirror-psp.timer` → `mirror-psp.service` denně v 1:10, nejvýš
  290 minut (`--minutes`), další noc pokračuje. Stáhne tisky nové nebo se
  změněnou značkou (změna řádku tisku, jeho následných tisků nebo průběhu
  v otevřených datech); soubor podle `idd` se stahuje jen jednou. Tisky,
  které z dat zmizí, smaže, ale ne víc než 5 % (pak `--accept-gone`).
- API zrcadla: `/v1/psp/page?url=`, `/v1/psp/documents/:idd?from=&to=`
  (nejvýš 60 stran, jiný rozsah se vyřízne podle značek ⟦s. N⟧),
  `/v1/psp/search?period=&q=&number=&part=&act=&types=&pending=1&needed=`.
  Nástroje `psp_*` čtou nejdřív zrcadlo a stránky parsují stejně jako ze
  živého webu; psp.cz se ptají jen na to, co zrcadlo nemá (tisk od poslední
  noci, nestažený soubor), a při výpadku, s poznámkou na začátku odpovědi.
- Rozdíly proti živému webu: hledání filtruje název stejně (bez diakritiky,
  podřetězec), ale buňky řádku (druh, stav, číslo Sb.) skládá z otevřených
  dat, ne z výpisu webu. Stav tisku je k poslední noci.
- Stav: `/v1/status` vrací `psp` (počty a poslední běh).

### Vládní materiály z ODok / eKLEP (`odok_*`)

Katalog legislativních materiálů vlády od roku 2007: návrhy zákonů,
nařízení vlády, vyhlášek a věcných záměrů z ministerstev a stanoviska vlády
k poslaneckým a senátním návrhům. Zdroj jsou otevřená data Úřadu vlády
(https://odok.gov.cz/portal/katalog/stranky/opendata/, jeden JSON za rok
`requests_YYYY.json`, rok poslední změny záznamu). Migrace `0032_odok.sql`,
kód `src/mirror/odok`.

- Ukládá se jen katalog (`odok_material`, `odok_run`): typ, stav,
  předkladatel, č. j., připomínkové řízení, důvod, klíčová slova, přílohy
  poslední verze a předpisy, které název mění (`amends`). Verze, připomínky a
  soubory se neukládají. Nástroj `odok_get_material` je čte z portálu živě,
  po jednom materiálu, na dotaz uživatele. Portál má v robots.txt
  `Disallow: /`, a proto se neprochází.
- Materiál, změněný později, zůstává ve starším ročním souboru i se starým
  stavem (171 z 8 763, 12/2026). Platí záznam s nejnovějším
  `date_modified`. Soubor 2018 má záznamy obalené jako `_source`.
- Vazba na sněmovní tisk: pole `psp` záznamu (číslo a období), nebo tabulka
  Sněmovny `tisk_eklep` z `tisky.zip` (`psp_eklep`, plní `psp sync`). Kde jsou
  obě, shodují se (978 z 978). `tisk_eklep` doplňuje i vládní návrhy, kterým
  ODok číslo tisku ještě nedal. Podle názvu se nepáruje.
- Ručně: `npx tsx scripts/mirror.ts odok sync [--all]`, `odok status`. První
  běh (prázdná tabulka) čte všechny roky, další jen letošní a loňský soubor.
- `mirror-odok.timer` → `mirror-odok.service` denně v 0:50, dva požadavky.
- API zrcadla: `/v1/odok/search?q=&type=&author=&status=&act=&open=&from=&to=`,
  `/v1/odok/materials/:pid`, `/v1/odok/tisk?period=&number=` (vládní fáze
  tisku pro `psp_get_tisk`).
- Stav: `/v1/status` vrací `odok` (počty, napojené na tisk, poslední běh).

### Databáze `files` (Vlastní zdroje)

Od přepnutí 16. 11. 2026 produkční databáze Vlastních souborů (dřív Neon;
přesun popisuje fáze 5 v [migrace-z-vercelu.md](migrace-z-vercelu.md),
jednorázový skript `deploy/web/migrace/migrate-db.sh`).

- Databáze `files` (UTF8, `C.UTF-8`, `CONNECT` jen pro `files_owner` a
  `dawmain_app`), vlastník `files_owner`. `pg_hba`: `host files
  files_owner,dawmain_app 10.10.10.4/32 scram-sha-256` (jen z `web`).
- `files_owner` — vlastník, **s `BYPASSRLS`** (skript `db-migrate.mjs` to
  vyžaduje), bez `CREATEROLE`: roli
  `dawmain_app` proto vytvořil ručně superuživatel (`NOLOGIN NOBYPASSRLS`),
  migrace `0002` ji jen zdědí. Heslo nastavené dodatečně
  `ALTER ROLE dawmain_app LOGIN PASSWORD …` + `GRANT CONNECT ON DATABASE
  files TO dawmain_app` (migrace `CONNECT` nedává).
- Hesla: `/root/files-db-urls.env` v CT `web` (600) — `DATABASE_URL_UNPOOLED`
  (owner, jen migrace) a `FILES_DATABASE_URL` (app). Do `/etc/dawmain/env`
  přijde jen `FILES_DATABASE_URL`.
- Migrace `0001`–`0007` aplikovány na PostgreSQL 17.11 bez chyby
  (`node scripts/db-migrate.mjs`, `nothing pending`).
- Přesun dat (jednorázově při přepnutí): `deploy/web/migrace/migrate-db.sh` (z Macu) kopíroval **jen data** —
  schéma, práva a RLS zůstávají z migrací; obnova běží v CT `pg` jako
  `postgres` (peer, bez hesla) v jedné transakci s `TRUNCATE`; dump jde z CT
  `web` přes hostitele, dočasně v `/var/lib/postgresql/migrate-db` (smaže se).
  Zkouška 16. 11. s pomocnou databází `files_src_test` (dočasný řádek
  `pg_hba`, obojí pak smazáno).

## Web a MCP (`web`, CT 103)

Dawmain (Next.js, web i `/api/mcp`), od 16. 11. 2026 jediná produkce (dřív
Vercel, viz [migrace-z-vercelu.md](migrace-z-vercelu.md)). Vytvořeno 15. 11. 2026, Debian 13,
neprivilegovaný, `nesting=1`, start po bootu, Node 22 (NodeSource),
`postgresql-client-17` pro zálohy.

- **Uživatel `dawmain`**, domovský adresář `/opt/dawmain-web`:
  `repo/` (klon přes read-only deploy klíč `dawmain-web` v repu GitHubu,
  klíč v `~/.ssh/id_ed25519`), `releases/<sha>/`, symlink `current`.
  Právo restartovat službu: `/etc/sudoers.d/dawmain-deploy`
  (`systemctl restart dawmain-web`, nic dalšího).
- **Nastavení** `/etc/dawmain/env` (`root:dawmain`, 640): proměnné ze sekce
  „Home server“ v `.env.example` a produkční klíče. Bez hesel v gitu.
- **Služba** `dawmain-web` (`/etc/systemd/system/`, z `deploy/web/`), port 3000
  na všech rozhraních CT; pevně `DAWMAIN_REQUIRE_AUTH=1`, `TRUST_FORWARDED_HOST=0`.
  `journalctl -u dawmain-web`.
- **Nasazení** (jako `dawmain`): `cd /opt/dawmain-web/repo && git fetch &&
  bash deploy/web/deploy.sh origin/main`. Build do nového adresáře, kontrola
  na portu 3100 (anonymní `/api/mcp` = 401, smoke test), pak přepnutí a restart;
  nezvedne-li se služba, vrátí předchozí vydání. Zůstane posledních pět vydání.
  Po změně unit souborů je zkopírovat do `/etc/systemd/system/` a
  `systemctl daemon-reload`.
- **Stav zdrojů** `dawmain-status.timer` (7:00–21:45 každých 15 min): zavolá
  `/api/status`, ať se zelené tečky na úvodní stránce obnovují i bez návštěvníků
  (route má `revalidate` 14 min). V noci kontrolu spustí první návštěvník.
- **Cron** `dawmain-cron.timer` (04:00, denní úklid Vlastních zdrojů). Na jeho
  denním běhu stojí lhůty v zásadách ochrany osobních údajů (výmaz knihovny
  „do týdne“, počty volání 12 měsíců). Ruční spuštění:
  `systemctl start dawmain-cron.service`, souhrn v `journalctl -u dawmain-cron`.
- **Záloha databáze** `dawmain-backup.timer` (02:30) → `backup-files.sh` (`pg_dump` →
  restic mimo stroj; nastavení `/etc/dawmain/backup.env`, heslo restic
  `/etc/dawmain/restic-password`). Nainstalovaná, zatím **vypnutá** a bez
  `backup.env`: záloha mimo stroj zatím neběží.
- **Jednorázové nástroje přesunu** (kontrola GO / NO-GO, kopie dat z Neonu) jsou
  pro záznam v `deploy/web/migrace/`; znovu se nespouštějí.
- **Zrcadlo** jde z webu přes LAN: `MIRROR_API_URL=http://192.168.0.52:8080`
  (API poslouchá jen na LAN adrese), bez Cloudflare Access.
- **API zrcadla ve více procesech** (21. 11. 2026): `MIRROR_API_WORKERS=3` v
  `mirror-api.service`, procesy sdílí port (`src/mirror/api/workers.ts`). Jeden
  proces narazil na jedno jádro při ~55 hledáních s otevřením rozhodnutí za
  sekundu (Postgres přitom skoro nečinný). Každý proces drží až 8 spojení
  `mirror_reader`. Spadlý proces se nahradí; když jich 5 po sobě spadne hned po
  startu, služba skončí a restartuje ji systemd. Změna unitu: zkopírovat do
  `/etc/systemd/system/`, `systemctl daemon-reload`, `restart mirror-api`.
- **Firewall a přístup** (20. 11. 2026): firewall Proxmoxu zapnutý
  (`/etc/pve/firewall/cluster.fw`: příchozí jen SSH a 8006 z `192.168.0.0/24` a
  ping, zbytek DROP); SSH na hostiteli jen klíčem
  (`/etc/ssh/sshd_config.d/10-key-only.conf`), heslo roota bere dál webové
  rozhraní. V kontejnerech `/etc/nftables.conf` zahazuje nová příchozí IPv6
  spojení mimo linku (LAN rozhraní má veřejnou IPv6 adresu) a běží
  `unattended-upgrades`.
- **Start po restartu** (20. 11. 2026): Postgres v CT `pg` čeká na vnitřní
  adresu (`/etc/systemd/system/postgresql@.service.d/wait-for-address.conf`,
  skript `/usr/local/sbin/wait-for-pg-address`). Bez toho po restartu hostitele
  nastartoval dřív, než `eth1` dostal `10.10.10.2`, poslouchal jen na localhostu
  a web i zrcadlo dostávaly ECONNREFUSED.
- **Balíčky hostitele**: repozitář `pve-no-subscription`
  (`/etc/apt/sources.list.d/proxmox.sources`); enterprise repozitáře vypnuté
  (`Enabled: false`), původní soubory v `/root/*.bak-2026-11-20`.
- **Tunel**: v `/etc/cloudflared/config.yml` na `app` míří `dawmain.davidzavada.cz`
  a `dawmain-novy.davidzavada.cz` na `http://10.10.10.4:3000` (záloha
  `config.yml.bak-2026-11-16`). Obě jména bez Cloudflare Access. WAF pravidlo
  *Skip* (Super Bot Fight Mode, managed rules, Browser Integrity Check) pro
  `/api/` a `/.well-known/`, jinak Cloudflare zastaví konektory Claude a ChatGPT.
