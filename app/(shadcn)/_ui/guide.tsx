"use client";

import { Check, Copy, ExternalLink } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { claudeInstallLink } from "@/app/(site)/_install-link";
import { AccountNote } from "./account-note";

/**
 * The setup guide in shadcn/ui: Tabs for the assistant and for the kind of
 * ChatGPT account, the steps as a numbered list in a card. The wording is
 * the site's own (app/(site)/_guide.tsx); the chosen assistant is kept in
 * the URL hash (#claude, #chatgpt) as there.
 */

const SAMPLE_QUESTION = "Najdi judikaturu Nejvyššího soudu k odpovědnosti provozovatele za škodu způsobenou psem.";

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable: the value stays selectable by hand.
    }
  }
  return (
    <div className="flex items-center gap-2 rounded-md border bg-background py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 font-mono text-[13px] break-words">{value}</code>
      <Button type="button" variant="ghost" size="sm" onClick={copy} aria-label={label} className="shrink-0">
        {copied ? <Check /> : <Copy />}
        {copied ? "Zkopírováno" : "Kopírovat"}
      </Button>
    </div>
  );
}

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
  body: (
    <>
      <p>{how} Pro vyzkoušení můžete použít třeba tento dotaz:</p>
      <CopyField value={SAMPLE_QUESTION} label="Zkopírovat ukázkový dotaz" />
    </>
  ),
});

const chatgptQuestion = question(
  <>
    Otevřete novou konverzaci a do pole pro zprávu napište <strong>@</strong> a vyberte Dawmain (nebo ho zapněte přes{" "}
    <strong>+</strong> vedle pole).
  </>,
);

const addServer = (lead: string) => (
  <>
    {lead} <strong>Pluginy</strong>, klikněte na <strong>+</strong> a zvolte <strong>Add custom MCP server</strong>. Jako
    název napište <em>Dawmain</em>, v části <strong>Connection</strong> vložte adresu níže, ověření nastavte na{" "}
    <strong>OAuth</strong>, potvrďte upozornění (<em>I understand and want to continue</em>) a klikněte na{" "}
    <strong>Create as a plugin</strong>.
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
      title: "Přidejte konektor",
      body: (
        <>
          <p>{addServer("Na chatgpt.com otevřete v postranním panelu")}</p>
          <CopyField value={endpoint} label="Zkopírovat adresu" />
          <p>
            Pokud volbu pro vlastní server nevidíte, zapněte nejdřív{" "}
            <strong>Nastavení → Zabezpečení a přihlášení → Režim vývojáře</strong>.
          </p>
        </>
      ),
    },
    login("ChatGPT"),
    chatgptQuestion,
  ];

  const company: Step[] = [
    {
      title: "Kdo může Dawmain přidat",
      body: (
        <>
          <p>
            Dawmain do firemního ChatGPT přidává a zveřejňuje <strong>vlastník nebo správce</strong> pracovního prostoru.
            Kdo to u vás je, uvidíte v <strong>Nastavení pracovního prostoru → Členové</strong>.
          </p>
          <p>
            Ostatní kolegové nic nastavovat nemusí – jakmile správce Dawmain zveřejní, jen se do něj jednou přihlásí
            (krok 4).
          </p>
        </>
      ),
    },
    {
      title: "Správce přidá konektor",
      body: (
        <>
          <p>{addServer("V postranním panelu otevřete")}</p>
          <CopyField value={endpoint} label="Zkopírovat adresu" />
          <p>Tím je konektor zatím jen pro vás – můžete si ho nejdřív vyzkoušet.</p>
        </>
      ),
    },
    {
      title: "Správce ho zveřejní pro firmu",
      body: (
        <p>
          V administraci pracovního prostoru (<strong>Nastavení pracovního prostoru → Pluginy</strong>) najděte koncept
          Dawmain a zvolte <strong>Publish</strong>. Pak se objeví mezi schválenými pluginy a kolegové ho najdou v{" "}
          <strong>Nastavení → Pluginy</strong>. Pokud jsou nástroje Dawmainu vypnuté, zapněte je přes{" "}
          <strong>••• → Action control</strong>.
        </p>
      ),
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
