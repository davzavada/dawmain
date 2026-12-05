"use client";

import { useUser } from "@clerk/nextjs";
import { Crown, FileText, Library, LogOut, Settings, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { initials } from "@/app/(site)/_zdroje/format";
import { avatarSrc, hasPro } from "@/app/(site)/_zdroje/hint";
import {
  manageAccount,
  rememberAccount,
  requestSignIn,
  signOut,
  useHintImage,
  useHintInitials,
  useZdroje,
} from "@/app/(site)/_zdroje/store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "cn";

/**
 * The account control at the right end of the header, as
 * app/(site)/_zdroje/account.tsx has it, from shadcn/ui parts. Signed out:
 * an outlined "Přihlásit se" button. Signed in: the avatar — the account's
 * picture from Clerk, the initials while there is none, a crown with Pro —
 * opening a menu: name and e-mail, Vlastní soubory, Zotero (only where the
 * deployment has it), Správa for an admin, Spravovat účet, and apart
 * Odhlásit se. Nothing at all on a deployment without Clerk.
 *
 * Until Clerk loads, both the button and an avatar the sign-in hint fills
 * in; shadcn.css shows the one the hint says (.hint-in / .hint-out), so the
 * header does not switch between them.
 */
export function AccountControl({ zotero = false }: { zotero?: boolean }) {
  const { auth } = useZdroje();
  if (auth === "none") return null;
  if (auth === "signed_out") return <SignInButton />;
  if (auth === "loading") {
    return (
      <>
        <SignInButton className="hint-out" />
        <span className="hint-in hint-avatar relative flex size-8 items-center justify-center rounded-full bg-muted bg-cover bg-center text-xs font-medium" aria-hidden="true" />
      </>
    );
  }
  return <AccountMenu zotero={zotero} />;
}

function SignInButton({ className }: { className?: string }) {
  return (
    <Button type="button" variant="outline" size="sm" className={cn("rounded-full px-3.5", className)} onClick={requestSignIn}>
      Přihlásit se
    </Button>
  );
}

/**
 * Whether the signed-in account is an admin named in the deployment settings
 * (GET /api/operator), asked once per page load and per account. Only shows
 * or hides the "Správa" link — the page answers 404 to anyone else.
 */
let operatorCheck: { userId: string; result: Promise<boolean> } | null = null;

function useOperator(userId: string | undefined): boolean {
  const [operator, setOperator] = useState(false);
  useEffect(() => {
    if (!userId) return;
    if (operatorCheck?.userId !== userId) {
      operatorCheck = {
        userId,
        result: fetch("/api/operator", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((body: unknown) => (body as { operator?: unknown } | null)?.operator === true)
          .catch(() => false),
      };
    }
    let live = true;
    void operatorCheck.result.then((ok) => {
      if (live) setOperator(ok);
    });
    return () => {
      live = false;
    };
  }, [userId]);
  return userId ? operator : false;
}

/** What fills the avatar's circle: the account's picture, or the initials when there is none or it does not load. */
function Face({ image, initials: text, pro, size }: { image: string | null; initials: string; pro: boolean; size: "sm" | "lg" }) {
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <span
      className={cn(
        "relative flex shrink-0 items-center justify-center rounded-full bg-muted font-medium",
        size === "sm" ? "size-8 text-xs" : "size-10 text-sm",
      )}
    >
      {image && broken !== image ? (
        <img src={avatarSrc(image)} alt="" className="size-full rounded-full object-cover" onError={() => setBroken(image)} />
      ) : (
        text
      )}
      {pro ? (
        <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-linear-to-b from-sun-top to-sun-bottom text-sun-ink ring-2 ring-(--chrome)">
          <Crown className="size-2.5" />
        </span>
      ) : null}
    </span>
  );
}

/** Only rendered signed in, so inside ClerkProvider. */
function AccountMenu({ zotero }: { zotero: boolean }) {
  const { user } = useUser();
  const { summary } = useZdroje();
  const hinted = useHintInitials();
  const hintedImage = useHintImage();
  const name = user?.fullName?.trim() || user?.username || user?.primaryEmailAddress?.emailAddress || "Účet";
  const email = user?.primaryEmailAddress?.emailAddress ?? "";
  // Before Clerk's user loads, the initials and the picture remembered from the last visit.
  const shown = user ? initials(name) : (hinted ?? initials(name));
  const image = user ? user.imageUrl || null : hintedImage;
  const pro = hasPro(summary);
  // An admin by role (Clerk's public metadata is readable here) or by the deployment's own list (asked once).
  const listed = useOperator(user?.id);
  const operator = listed || user?.publicMetadata?.role === "admin";

  useEffect(() => {
    if (user) rememberAccount(initials(name), user.imageUrl || null);
  }, [user, name]);

  return (
    // Not modal: the page keeps scrolling under the open menu, and Clerk's own dialogs open freely from its items.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        className="rounded-full outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        aria-label={`Účet${pro ? " (Pro)" : ""}`}
        title={pro ? "Účet · Pro" : "Účet"}
      >
        <Face image={image} initials={shown} pro={pro} size="sm" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="flex items-center gap-3 py-2 font-normal">
          <Face image={image} initials={shown} pro={false} size="lg" />
          <span className="grid min-w-0 flex-1 leading-tight">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-sm font-medium">{name}</span>
              {pro ? <Badge variant="secondary">Pro</Badge> : null}
            </span>
            {email ? <span className="truncate text-xs text-muted-foreground">{email}</span> : null}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {/* Plain links: these pages have the other root layout, so the browser loads them whole. */}
          <DropdownMenuItem asChild>
            <a href="/soubory">
              <FileText />
              Vlastní soubory
            </a>
          </DropdownMenuItem>
          {zotero ? (
            <DropdownMenuItem asChild>
              <a href="/zotero">
                <Library />
                Zotero
              </a>
            </DropdownMenuItem>
          ) : null}
          {operator ? (
            <DropdownMenuItem asChild>
              <a href="/sprava">
                <Users />
                Správa
                <span className="ml-auto text-xs text-muted-foreground">Správce</span>
              </a>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={manageAccount}>
            <Settings />
            Spravovat účet
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={signOut}>
          <LogOut />
          Odhlásit se
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
