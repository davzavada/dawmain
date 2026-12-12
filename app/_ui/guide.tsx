"use client";

import { ExternalLink } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { claudeInstallLink } from "@/app/_install-link";
import { AccountNote } from "./account-note";

/**
 * The setup guide: Tabs for the assistant and for the kind of ChatGPT
 * account (ChatGPT through the published Dawmain plugin), the steps as a numbered list in a card. The chosen assistant is
 * kept in the URL hash (#claude, #chatgpt).
 */

interface Step {
  title: string;
  body: ReactNode;
}

function Steps({ steps }: { steps: Step[] }) {
  return (
    <ol className="overflow-hidden rounded-xl border bg-card shadow-xs">
      {steps.map((step, i) => (
        <li key={step.title} className="flex gap-4 border-b p-5 last:border-b-0">
          {/* The step's number in the sun's own gradient. */}
          <span
            className="flex size-7 shrink-0 items-center justify-center rounded-full bg-linear-to-b from-sun-top to-sun-bottom text-sm font-semibold text-sun-ink"
            aria-hidden="true"
          >
            {i + 1}
          </span>
          <div className="min-w-0 flex-1 space-y-3 text-sm leading-relaxed text-foreground/75 [&_strong]:font-medium [&_strong]:text-foreground">
            <h3 className="text-base leading-7 font-semibold text-foreground">{step.title}</h3>
            {step.body}
          </div>
        </li>
      ))}
    </ol>
  );
}

const login = (app: string): Step => ({
  title: "Přihlaste se",
  body: (
    <p>
      {app === "ChatGPT" ? "Při prvním použití se otevře okno Dawmain." : "Otevře se okno Dawmain."} Zaregistrujte se
      e-mailem, nebo se přihlaste, pokud už účet máte. Pak se vrátíte zpět do {app === "ChatGPT" ? "ChatGPT" : "aplikace"}.
    </p>
  ),
});

const question = (how: ReactNode): Step => ({
  title: "Zeptejte se",
  body: <p>{how}</p>,
});

const chatgptQuestion = question(
  <>
    Otevřete novou konverzaci a do pole pro zprávu napište <strong>@</strong> a vyberte Dawmain (nebo ho zapněte přes{" "}
    <strong>+</strong> vedle pole).
  </>,
);

/** Dawmain's page in ChatGPT's plugin directory: it opens the plugin with its Connect button. */
const CHATGPT_PLUGIN = "https://chatgpt.com/plugins/plugin_asdk_app_6b057f78a0808191905833a8d015646d";

const addPlugin = (lead: string) => (
  <>
    <p>
      {lead} V ChatGPT se otevře stránka pluginu Dawmain, tam klikněte na <strong>Připojit</strong>.
    </p>
    <Button asChild>
      <a href={CHATGPT_PLUGIN} target="_blank" rel="noopener noreferrer">
        Přidat Dawmain do ChatGPT
        <ExternalLink />
      </a>
    </Button>
    <p>
      Najdete ho i sami: v postranním panelu otevřete <strong>Pluginy</strong> a do hledání napište <em>Dawmain</em>.
    </p>
  </>
);

export function Guide({ endpoint: fallback }: { endpoint: string }) {
  const [endpoint, setEndpoint] = useState(fallback);
  const [platform, setPlatform] = useState("claude");
  useEffect(() => {
    setEndpoint(`${window.location.origin}/api/mcp`);
    // Open the guide a shared link names (#chatgpt) and bring it into view.
    function follow() {
      const hash = window.location.hash.slice(1);
      if (hash !== "claude" && hash !== "chatgpt") return;
      setPlatform(hash);
      document.getElementById("pripojeni")?.scrollIntoView();
    }
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  function choose(id: string) {
    setPlatform(id);
    history.replaceState(null, "", `#${id}`);
  }

  const claude: Step[] = [
    {
      title: "Přidejte konektor",
      body: (
        <>
          <p>
            Klikněte na tlačítko. Na claude.ai se otevře okno <strong>Přidat vlastní konektor</strong> s vyplněným názvem
            i adresou – stačí je potvrdit.
          </p>
          <Button asChild>
            <a href={claudeInstallLink(endpoint)} target="_blank" rel="noopener noreferrer">
              Přidat Dawmain do Claude
              <ExternalLink />
            </a>
          </Button>
        </>
      ),
    },
    login("Claude"),
    question(<>Otevřete novou konverzaci a v nabídce nástrojů u pole pro zprávu zkontrolujte, že je Dawmain zapnutý.</>),
  ];

  const personal: Step[] = [
    {
      title: "Přidejte plugin",
      body: addPlugin("Klikněte na tlačítko."),
    },
    login("ChatGPT"),
    chatgptQuestion,
  ];

  const company: Step[] = [
    {
      title: "Správce plugin povolí",
      body: (
        <>
          <p>
            Ve firemním ChatGPT rozhoduje o pluginech <strong>vlastník nebo správce</strong> pracovního prostoru. Kdo to
            u vás je, uvidíte v <strong>Nastavení pracovního prostoru → Členové</strong>.
          </p>
          <p>
            Správce v <strong>Nastavení pracovního prostoru → Pluginy</strong> najde Dawmain a povolí ho. Pokud jsou jeho
            nástroje vypnuté, zapne je přes <strong>••• → Action control</strong>.
          </p>
        </>
      ),
    },
    {
      title: "Přidejte plugin",
      body: addPlugin("Každý, kdo chce Dawmain používat, klikne na tlačítko."),
    },
    {
      title: "Přihlaste se",
      body: (
        <p>
          Každý uživatel (i správce) se při prvním použití přihlásí svým vlastním účtem Dawmain: otevře se okno Dawmain,
          zaregistrujte se e-mailem, nebo se přihlaste, pokud už účet máte. Pak se vrátíte zpět do ChatGPT.
        </p>
      ),
    },
    chatgptQuestion,
  ];

  return (
    <div className="flex flex-col gap-4">
      <AccountNote />
      <Tabs value={platform} onValueChange={choose} className="gap-4">
      <TabsList aria-label="Kterého asistenta používáte?">
        <TabsTrigger value="claude" className="px-4 data-[state=active]:bg-card">Claude</TabsTrigger>
        <TabsTrigger value="chatgpt" className="px-4 data-[state=active]:bg-card">ChatGPT</TabsTrigger>
      </TabsList>
      <TabsContent value="claude">
        <Steps steps={claude} />
      </TabsContent>
      <TabsContent value="chatgpt">
        <Tabs defaultValue="osobni" className="gap-4">
          <TabsList aria-label="Jaký účet máte?" className="h-8">
            <TabsTrigger value="osobni" className="px-3 text-xs data-[state=active]:bg-card">Osobní účet</TabsTrigger>
            <TabsTrigger value="firemni" className="px-3 text-xs data-[state=active]:bg-card">Firemní účet</TabsTrigger>
          </TabsList>
          <TabsContent value="osobni">
            <Steps steps={personal} />
          </TabsContent>
          <TabsContent value="firemni">
            <Steps steps={company} />
          </TabsContent>
        </Tabs>
      </TabsContent>
      </Tabs>
    </div>
  );
}
