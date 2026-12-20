<img src="public/logo.svg" alt="" width="76" align="right">

# Dawmain

**David Závada**

Přístup k judikatuře a právním předpisům s AI by podle mě neměl být možný jen
přes komerční nástroje, ale v době, kdy jsou ta data dobře přístupná a provoz
zvládne i server doma, mi přišlo, že by měla existovat nekomerční alternativa.
Budu rád, pokud nástroj vyzkoušíte :)

## Jak to funguje?

Server hledá v oficiálních databázích - funguje jako nachytřený Google.
České předpisy (e-Sbírka), judikaturu českých soudů, sněmovní tisky, katalog
ODok a metodiky úřadů si pravidelně kopíruje do vlastní databáze (předpisy,
judikaturu, tisky a katalog každý den, metodiky jednou týdně), aby v nich
hledal rychleji; odkazy vždy vedou na originál a co v kopii chybí nebo když
kopie neodpoví, čte ze zdroje živě. Živě se čte i právo EU (EUR-Lex, Soudní
dvůr EU), infoSoud, slovenské právo, podklady ODok a katalog literatury.
Kdo má režim Pro, může připojit svou knihovnu Zotero
a nahrát vlastní soubory. Režim Pro je taky zdarma, jen je v testovacím
provozu - napište mi případně e-mail o přístup (kontakt je na
[webu](https://dawmain.davidzavada.cz)).

Konkrétně je server napojený na judikaturu:

- Nejvyššího soudu - dostupné [zde](https://rozhodnuti.nsoud.cz)
- Nejvyššího správního soudu - dostupné [zde](https://vyhledavac.nssoud.cz)
- Ústavního soudu (NALUS) - dostupné [zde](https://nalus.usoud.cz)
- obecných soudů - dostupné [zde](https://rozhodnuti.justice.cz)
- Soudního dvora EU (InfoCuria) - dostupné [zde](https://infocuria.curia.europa.eu)

Právní předpisy: [e-Sbírka](https://www.e-sbirka.cz); české legislativní
materiály (sněmovní tisky s důvodovou zprávou, rozdílovou tabulkou, RIA a
průběhem projednávání): [Poslanecká sněmovna](https://www.psp.cz/sqw/tisky.sqw);
vládní návrhy před Sněmovnou (připomínkové řízení, verze, vypořádání připomínek):
[ODok / eKLEP](https://odok.gov.cz/portal/veklep/) Úřadu vlády;
unijní legislativa, judikatura a legislativní materiály:
[EUR-Lex](https://eur-lex.europa.eu).

Slovenské právo přes [Slov-Lex](https://www.slov-lex.sk): předpisy ze Zbierky
zákonov SR v kterémkoli znění, legislativní procesy z eLegislatívy (včetně
důvodových zpráv) a rozhodnutí slovenských soudů — všech všeobecných súdů
včetně NS SR a NSS SR i vybraných judikátů s právní větou. Server je
použije, jen když se otázka týká slovenského práva nebo srovnání CZ/SK.
Rozhodnutí Ústavného súdu SR (1993–dosud) čte z jeho vlastní databáze na ustavnysud.sk.

Doktrína (knihy, kapitoly, články) přes
[UKAŽ](https://cuni.primo.exlibrisgroup.com/discovery/search?vid=420CKIS_INST:UKAZ)
Univerzity Karlovy (Primo: katalog UK a Central Discovery Index licencovaných
e-zdrojů). Vrací bibliografické záznamy s odkazem na záznam a na vyžádání
jeden záznam v plném znění — celý abstrakt a obsah, podle kterých se pozná,
zda je dílo k věci. Text díla se nestahuje; k němu vede odkaz na záznam
(u licencovaných titulů přes vzdálený přístup UK). (Peace Palace Library
byla vyřazena: její WorldCat Discovery blokuje adresy serverů.)

**Vlastní zdroje (Pro).** Kdo má režim Pro (je zdarma, v testovacím provozu ho přiděluji ručně), si
na webu nahraje vlastní knihy, články, komentáře a vzory. Na server se ukládá nahraný soubor i jeho převedený text
(podrobnosti a doby uchování jsou v zásadách na webu). Asistent v dokumentech pak hledá a
čte vedle oficiálních databází. Funguje to jen s přihlášením vlastním účtem.
Záloha to není, text svých dokumentů si ale
můžete stáhnout. Pravidla jsou v
[podmínkách užití](https://dawmain.davidzavada.cz/podminky), o datech v
[zásadách ochrany osobních údajů](https://dawmain.davidzavada.cz/soukromi).

**Zotero (Pro).** S režimem Pro a přihlášením vlastním účtem si na webu
(tlačítko „Připojit Zotero“) propojíte svou knihovnu na zotero.org. Asistent
v ní pak hledá a čte vedle oficiálních databází: záznamy, poznámky, anotace a
text příloh, v osobní knihovně i ve skupinách. Při připojení si vyberete
„Jen číst“, nebo „Číst a ukládat“ - pak asistent na požádání přidá do osobní
knihovny jednu novou položku (`zotero_save`). Nic existujícího Dawmain nikdy
nezmění ani nesmaže a do skupin nezapisuje. Když Zotero text PDF
nezaindexoval, Dawmain si soubor na dotaz stáhne, přečte a neuloží.
Odpojit jde kdykoli na webu nebo smazáním klíče na zotero.org. Skupina
„Zotero“ na hlavní stránce (pod Vlastními zdroji), položka v nabídce účtu
a nástroje `zotero_*` se objeví, až bude Zotero na webu zapnuté.

## Endpoint

```
https://dawmain.davidzavada.cz/api/mcp
```

V Claude stačí
[tento odkaz](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Dawmain&connectorUrl=https%3A%2F%2Fdawmain.davidzavada.cz%2Fapi%2Fmcp):
otevře okno „Přidat vlastní konektor“ s vyplněným názvem i adresou, které jen
potvrdíte. Ručně: **Nastavení → Konektory → Přidat vlastní konektor** a vložit
adresu výše. V ChatGPT je Dawmain
[plugin](https://chatgpt.com/plugins/plugin_asdk_app_6b057f78a0808191905833a8d015646d):
otevřít a **Připojit** (návod na [webu](https://dawmain.davidzavada.cz/#chatgpt)).

Po přidání konektoru se otevře přihlášení - stačí registrace e-mailem.

Rešeršní návod (jak se ptát soudů, které filtry zužují hledání, jak číst a
citovat) si asistent vyžádá od konektoru sám (`dawmain_guide`) na začátku
každé rešerše, vždy v aktuální verzi - nic dalšího není třeba instalovat.
Kdo chce, může si ho nahrát i jako skill (odkaz ke stažení je na webu).

---

Server i databáze běží u mě doma v Česku, před nimi je Cloudflare.
Technická dokumentace: [docs/development.md](docs/development.md), provoz
serveru: [docs/infra/proxmox.md](docs/infra/proxmox.md).
