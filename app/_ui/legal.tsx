import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Markdown } from "@/src/content/markdown";
import { Page } from "./page";

/** A legal page: the way back, the heading with the effective date, the text (an editable one, src/content/texts.ts). */
export function LegalPage({ title, effective, source, children }: { title: string; effective: string; source: string; children?: ReactNode }) {
  return (
    <Page className="max-w-3xl gap-8">
      <Link href="/" className="flex items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" />
        Hlavní stránka
      </Link>
      <header className="flex flex-col gap-2 border-b pb-6">
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground">Účinné od {effective}</p>
      </header>
      <article className="prose-site">
        <Markdown source={source} sections />
      </article>
      {children}
    </Page>
  );
}
