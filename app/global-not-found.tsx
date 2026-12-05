import type { Metadata } from "next";
import { Geist } from "next/font/google";
import { Button } from "@/components/ui/button";
import "./(shadcn)/shadcn.css";

/**
 * The 404 for a URL no route matches. The app has two root layouts
 * (app/(shadcn), app/(site)), so there is no single one to draw it in: Next
 * answers with this page on its own, without rendering a layout
 * (experimental.globalNotFound in next.config.ts). notFound() thrown inside
 * a route still shows that group's not-found.tsx.
 */

const geist = Geist({ subsets: ["latin", "latin-ext"], variable: "--font-geist-sans" });

export const metadata: Metadata = {
  title: "Stránka nenalezena - Dawmain",
  description: "Tahle stránka tu není.",
};

export default function GlobalNotFound() {
  return (
    <html lang="cs" className={geist.variable}>
      <body className="font-sans">
        <main className="mx-auto flex min-h-svh max-w-md flex-col items-start justify-center gap-4 px-6">
          <img src="/logo.svg" alt="" width={40} height={40} className="rounded-lg" />
          <p className="text-sm font-medium text-muted-foreground">Chyba 404</p>
          <h1 className="text-3xl font-semibold tracking-tight">Tahle stránka tu není</h1>
          <p className="leading-relaxed text-foreground/75">Adresa je možná překlepnutá, nebo stránka zmizela.</p>
          <Button asChild size="lg" className="rounded-full px-6">
            <a href="/">Na hlavní stránku</a>
          </Button>
        </main>
      </body>
    </html>
  );
}
