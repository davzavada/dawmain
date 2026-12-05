"use client";

import { useUser } from "@clerk/nextjs";
import { Check } from "lucide-react";
import { requestSignUp, useZdroje } from "@/app/(site)/_zdroje/store";
import { Button } from "@/components/ui/button";
import { cn } from "cn";

/**
 * Above the setup guide: a visitor is told to make an account first (the
 * connector signs in under it), with "Zaregistrovat se"; a signed-in user
 * gets a short line that the account is there. Until Clerk loads, both, and
 * shadcn.css shows the one the sign-in hint says. Nothing on a deployment
 * without Clerk. As app/(site)/_zdroje/account-note.tsx.
 */
export function AccountNote() {
  const { auth } = useZdroje();
  if (auth === "none") return null;
  if (auth === "signed_out") return <RegisterBox />;
  if (auth === "loading") {
    return (
      <>
        <RegisterBox className="hint-out" />
        <SignedInLine className="hint-in" />
      </>
    );
  }
  return <SignedInUser />;
}

function RegisterBox({ className }: { className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl border bg-card p-4 shadow-xs", className)}>
      <div className="min-w-0 flex-1 basis-64">
        <p className="text-sm font-semibold">Nejdřív si založte účet</p>
        <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">
          Dawmain se připojuje pod vaším účtem. Zaregistrujte se e-mailem nebo přes Google, pak pokračujte podle návodu
          níže.
        </p>
      </div>
      <Button type="button" onClick={requestSignUp}>
        Zaregistrovat se
      </Button>
    </div>
  );
}

/** Only rendered signed in, so inside ClerkProvider. */
function SignedInUser() {
  const { user } = useUser();
  return <SignedInLine name={user?.fullName || user?.primaryEmailAddress?.emailAddress || null} />;
}

function SignedInLine({ name, className }: { name?: string | null; className?: string }) {
  return (
    <p className={cn("flex items-center gap-2 text-sm text-muted-foreground", className)}>
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white">
        <Check className="size-3" strokeWidth={3} />
      </span>
      <span>{name ? `Účet máte, přihlášeni jako ${name}.` : "Účet máte."} Pokračujte podle návodu níže.</span>
    </p>
  );
}
