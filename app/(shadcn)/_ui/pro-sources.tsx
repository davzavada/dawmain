"use client";

import { BookMarked, Library, Lock, type LucideIcon, Upload } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { filesRowView } from "@/app/(site)/_zdroje/hint";
import { requestSignIn, useZdroje } from "@/app/(site)/_zdroje/store";
import { useZoteroStatus } from "@/app/(site)/_zdroje/zotero-status";
import { DATABASES } from "@/src/mcp/databases";
import { cn } from "cn";

/**
 * The Pro sources of the home page as cards, with the states
 * app/(site)/_zdroje/own-sources.tsx gives its rows: Vlastní soubory, Zotero
 * (always listed; locked where the deployment cannot connect it) and UKAŽ —
 * only for an account an admin switched it on for. A visitor sees them
 * under a lock with nothing to click; signed in, the whole card leads to
 * its page (of the other root layout, so a plain link), with a lock only
 * without Pro. Until Clerk loads they read as for a visitor: the cards keep
 * their size, only the lock goes.
 */

const UKAZ = DATABASES.find((db) => db.canaryId === "primo");

/** A click the server would answer with the sign-in anyway (an expired session). */
function intercept(signedOut: boolean) {
  return (event: MouseEvent) => {
    if (!signedOut) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    requestSignIn();
  };
}

function Card({
  icon: Icon,
  title,
  text,
  locked,
  href,
  onClick,
  external = false,
}: {
  icon: LucideIcon;
  title: string;
  text: ReactNode;
  locked: boolean;
  href?: string;
  onClick?: (event: MouseEvent) => void;
  external?: boolean;
}) {
  const body = (
    <>
      <span className="flex items-center gap-2.5">
        <span className="flex size-7 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <Icon className="size-4" />
        </span>
        <span className="text-sm font-semibold">{title}</span>
        {locked ? <Lock className="ml-auto size-3.5 text-muted-foreground" aria-label="Jen s Pro" /> : null}
      </span>
      <span className="text-sm leading-relaxed text-muted-foreground">{text}</span>
    </>
  );
  const frame = "flex flex-col gap-2 rounded-xl border bg-card p-4 shadow-xs";
  if (!href) return <div className={frame}>{body}</div>;
  return (
    <a
      href={href}
      onClick={onClick}
      className={cn(frame, "transition-colors outline-none hover:border-input focus-visible:ring-[3px] focus-visible:ring-ring/50")}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      {body}
    </a>
  );
}

export function ProSources({ zotero, texts }: { zotero: boolean; texts: { files: string; zotero: string; ukaz: string } }) {
  const { auth, summary } = useZdroje();
  const signedIn = auth === "signed_in";
  const status = useZoteroStatus(signedIn && zotero);
  // The server may know better than the client that nobody is signed in (an expired session).
  const expired = status?.state === "signed_out";
  const connection = status?.state === "ok" ? status : null;

  let zoteroText = texts.zotero;
  if (signedIn && connection?.pro && !connection.connection) {
    if (connection.revoked) zoteroText = "Klíč přestal platit - připojte Zotero znovu.";
    else if (connection.unreadable) zoteroText = "Připojení je potřeba obnovit - připojte Zotero znovu.";
  }

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Card
        icon={Upload}
        title="Vlastní soubory"
        text={texts.files}
        locked={signedIn ? filesRowView(summary).locked : true}
        href={signedIn ? "/soubory" : undefined}
      />
      <Card
        icon={Library}
        title="Zotero"
        text={zoteroText}
        locked={!signedIn || !zotero || (connection !== null && !connection.pro)}
        href={signedIn && zotero ? "/zotero" : undefined}
        onClick={intercept(expired)}
      />
      {signedIn && UKAZ && summary?.state === "ok" && summary.ukaz === true ? (
        <Card icon={BookMarked} title={UKAZ.label} text={texts.ukaz} locked={false} href={UKAZ.href} external />
      ) : null}
    </div>
  );
}
