import { ArrowDown, ArrowRight, Crown, Landmark, Link2, type LucideIcon, ScrollText, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CONTACT } from "@/src/content/contact";
import { Markdown } from "@/src/content/markdown";
import { siteTexts } from "@/src/content/store";
import { productionOrigin } from "@/src/runtime";
import { zoteroConfigured } from "@/src/zotero/config";
import { Demo } from "./_ui/demo";
import { Guide } from "./_ui/guide";
import { SiteFooter } from "./_ui/page";
import { ProSources } from "./_ui/pro-sources";
import { SourceCard, Stats } from "./_ui/sources";

/** The author's other project, linked at the end of the page. */
const OWL_URL = "https://owl.davidzavada.cz/";

/** The page's column, and the wider one of the first screen. */
const COLUMN = "mx-auto w-full max-w-[52rem] px-4 md:px-8";
const WIDE = "mx-auto w-full max-w-6xl px-4 md:px-8";

/** What the connector gives an assistant, one card each. */
const FEATURES: Array<{ icon: LucideIcon; title: string; text: string }> = [
  {
    icon: Search,
    title: "Hledá v judikatuře",
    text: "Nejvyšší soud, Nejvyšší správní soud a Ústavní soud jedním dotazem, k tomu obecné soudy a Soudní dvůr EU.",
  },
  {
    icon: ScrollText,
    title: "Čte předpisy v platném znění",
    text: "České zákony z e-Sbírky a unijní právo z EUR-Lexu. Na přání i znění účinné k datu, které určíte.",
  },
  {
    icon: Link2,
    title: "Cituje s odkazem",
    text: "Každé rozhodnutí dostanete s odkazem do oficiální databáze, kde si ho sami ověříte.",
  },
  {
    icon: Landmark,
    title: "Dohledá úmysl zákonodárce",
    text: "Sněmovní tisky a důvodové zprávy z Poslanecké sněmovny, když nestačí jen text zákona.",
  },
];

/** Things to ask, to show the range. */
const QUESTIONS = [
  "Jak soudy vykládají výpověď z nájmu bytu podle § 2288 o. z.?",
  "Jaké znění § 52 zákoníku práce platilo 1. 3. 2020?",
  "Najdi rozsudky Soudního dvora EU k čl. 17 GDPR.",
];

/** The title with its last two words over a stroke of the sun's light. */
function Title({ text }: { text: string }) {
  const words = text.trim().split(/\s+/);
  if (words.length < 4) return text;
  const tail = words.splice(-2).join(" ");
  return (
    <>
      {words.join(" ")}{" "}
      <span className="bg-linear-to-r from-sun-top to-sun-bottom bg-[length:100%_0.28em] dark:from-sun-top/45 dark:to-sun-bottom/55 bg-[position:0_92%] box-decoration-clone bg-no-repeat">
        {tail}
      </span>
    </>
  );
}

/**
 * Static: the texts are editable ones (src/content/texts.ts), read at build
 * and after an admin saves them on /sprava/texty — never per visit.
 *
 * The home page from shadcn/ui components. The first screen says what the
 * site is and shows it at work — the title, the way on, three numbers and a
 * conversation with a real answer — on a phone one under another, on a wide
 * screen side by side, with the logo's sun rising over its bottom edge.
 * Below the horizon two bands of light across the window, as on the site:
 * what the connector can do and where it reads in the dawn; how to connect,
 * the Pro sources and the notes in a deeper shade.
 */
export default async function Home() {
  const texts = await siteTexts();
  const endpoint = `${productionOrigin() ?? "https://dawmain.davidzavada.cz"}/api/mcp`;
  return (
    <div className="home">
      <div className="home-top">
        <section id="uvod" className={`${WIDE} @container my-auto py-8 md:py-10`}>
          <div className="grid items-center gap-x-12 gap-y-8 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,27rem)]">
            <div className="flex flex-col items-start gap-5">
              <p className="flex items-center gap-2 rounded-full border bg-card py-1 pr-3 pl-2 text-xs font-medium text-muted-foreground shadow-xs">
                <span className="size-2 rounded-full bg-linear-to-b from-sun-top to-sun-bottom" aria-hidden="true" />
                Pro Claude a ChatGPT · zdarma a nekomerčně
              </p>
              <h1 className="text-[32px] leading-[1.12] font-semibold tracking-tight text-balance sm:text-[40px] @4xl:text-[44px]">
                <Title text={texts["home.title"]} />
              </h1>
              <p className="max-w-xl text-base leading-relaxed text-pretty text-foreground/75 sm:text-[17px]">
                Připojte si Dawmain k asistentovi, kterého už používáte. Začne hledat v rozhodnutích soudů a v předpisech
                přímo v oficiálních databázích a k nalezeným rozhodnutím přidá odkaz, kde si je ověříte.
              </p>
              <div className="flex w-full flex-wrap gap-2.5 sm:w-auto">
                <Button asChild size="lg" className="h-11 flex-1 rounded-full px-6 text-[15px] shadow-sm sm:flex-none">
                  <a href="#pripojeni">
                    Jak se připojit
                    <ArrowDown />
                  </a>
                </Button>
                <Button asChild size="lg" variant="outline" className="h-11 flex-1 rounded-full px-6 text-[15px] sm:flex-none">
                  <a href="#umi">Co umí</a>
                </Button>
              </div>
              <div className="w-full pt-1">
                <Stats />
              </div>
            </div>
            <Demo />
          </div>
        </section>

        {/* The logo's sun, rising over the dawn band's top edge (shadcn.css, .sun). */}
        <div className="sun" aria-hidden="true">
          <span className="sun-glow" />
          <span className="sun-disc" />
        </div>
      </div>

      <div className="home-tail">
        <div className="band-dawn flex flex-col gap-14 pt-14 pb-14">
          <section id="umi" className={`${COLUMN} flex flex-col gap-4`}>
            <h2 className="text-xl font-semibold tracking-tight">Co umí</h2>
            <ul className="grid gap-3 sm:grid-cols-2">
              {FEATURES.map(({ icon: Icon, title, text }) => (
                <li key={title} className="flex gap-3.5 rounded-xl border bg-card p-4 shadow-xs">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-linear-to-b from-sun-top to-sun-bottom text-sun-ink">
                    <Icon className="size-[18px]" />
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-[15px] leading-6 font-semibold">{title}</h3>
                    <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{text}</p>
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex flex-col gap-2 pt-1">
              <p className="text-[13px] font-medium text-muted-foreground">Zeptat se můžete třeba takhle:</p>
              <ul className="flex flex-col items-start gap-1.5">
                {QUESTIONS.map((q) => (
                  <li key={q} className="rounded-2xl rounded-bl-md border bg-card px-3.5 py-1.5 text-sm shadow-xs">
                    {q}
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section id="zdroje" className={`${COLUMN} flex flex-col gap-4`}>
            <h2 className="text-xl font-semibold tracking-tight">Jaké zdroje má asistent k dispozici?</h2>
            {/* Two columns on wide screens: case law on the left, legislation and Slovakia on the right. */}
            <div className="grid gap-4 md:grid-cols-2">
              <SourceCard group="Judikatura" />
              <div className="flex flex-col gap-4">
                <SourceCard group="Předpisy" className="flex-1" />
                <SourceCard group="Slovensko" className="flex-1" />
              </div>
            </div>
          </section>
        </div>

        <div className="band-dusk flex flex-1 flex-col gap-14 pt-14">
          <section id="pripojeni" className={`${COLUMN} flex flex-col gap-4`}>
            <h2 className="text-xl font-semibold tracking-tight">Jak se připojit</h2>
            <Guide endpoint={endpoint} />
          </section>

          <section id="pro" className={`${COLUMN} flex flex-col gap-4`}>
            <div className="flex flex-col gap-1.5">
              <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
                <Crown className="size-5 text-amber-600 dark:text-amber-400" />
                Pro (právníky)
              </h2>
              <div className="text-sm leading-relaxed text-foreground/75 [&_a]:font-medium [&_a]:text-foreground [&_a]:underline [&_a]:decoration-sun-bottom [&_a]:underline-offset-4">
                <Markdown source={texts["sources.pro"]} />
              </div>
            </div>
            {/* Client island: what a signed-in account sees comes from the shared summary and the Zotero status. */}
            <ProSources
              zotero={zoteroConfigured()}
              texts={{ files: texts["sources.files"], zotero: texts["sources.zotero"], ukaz: texts["sources.ukaz"] }}
            />
          </section>

          <section className={`${COLUMN} flex flex-col gap-4 pb-10`}>
            {/* The author's own words: the site's intro (an editable text), signed. */}
            <figure className="flex flex-col gap-3 rounded-xl border bg-card p-5 shadow-xs">
              <blockquote className="space-y-3 text-[15px] leading-relaxed text-pretty text-foreground/80">
                <Markdown source={texts["home.lead"]} />
              </blockquote>
              <figcaption className="flex items-center gap-2.5 text-sm">
                <img src="/logo.svg" alt="" width={28} height={28} className="rounded-md" />
                <span>
                  <span className="font-semibold">David Závada</span>
                  <span className="text-muted-foreground"> · autor Dawmainu</span>
                </span>
              </figcaption>
            </figure>
            <a
              href={OWL_URL}
              className="group flex items-center gap-4 rounded-xl border bg-card px-5 py-4 shadow-xs transition-colors hover:border-input"
            >
              <img src="/owl.svg" alt="" width={32} height={32} className="shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">Owl</span>
                <span className="block text-sm text-muted-foreground">{texts["home.owl"]}</span>
              </span>
              <ArrowRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
            </a>
            <p className="text-sm text-muted-foreground">
              Kdyby cokoli nešlo, napište mi na{" "}
              <a href={`mailto:${CONTACT}`} className="font-medium text-foreground underline decoration-sun-bottom underline-offset-4">
                {CONTACT}
              </a>
              .
            </p>
          </section>

          <SiteFooter className={`${COLUMN} mt-auto`} />
        </div>
      </div>
    </div>
  );
}
