import Link from "next/link";
import type { ReactNode } from "react";
import { cn } from "cn";

/** The frame of an ordinary page: a centred column, and the legal links under it. */
export function Page({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="flex flex-1 flex-col">
      <div className={cn("mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 px-4 py-8 md:px-8", className)}>{children}</div>
      <SiteFooter className="mx-auto w-full max-w-5xl px-4 md:px-8" />
    </div>
  );
}

/** The heading of a page, with what belongs at its right end. */
export function PageHeader({ title, description, children }: { title: string; description?: ReactNode; children?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </header>
  );
}

/** The links every page ends with. */
export function SiteFooter({ className }: { className?: string }) {
  return (
    <footer className={className}>
      <div className="flex flex-wrap gap-x-5 gap-y-2 border-t py-5 text-[13px] text-muted-foreground">
        <Link href="/podminky" className="hover:text-foreground">
          Podmínky užití
        </Link>
        <Link href="/soukromi" className="hover:text-foreground">
          Ochrana osobních údajů
        </Link>
      </div>
    </footer>
  );
}
