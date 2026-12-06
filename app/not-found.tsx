import { Button } from "@/components/ui/button";
import { Page } from "./_ui/page";

export const metadata = {
  title: "Stránka nenalezena - Dawmain",
  description: "Tahle stránka tu není.",
};

/**
 * The 404 for every URL no route matches (and for notFound(), e.g. the admin
 * pages to anyone but an admin). It renders inside the root layout, so the
 * header and the navigation stay; Next answers it with status 404 and adds
 * noindex itself. Static, like the other pages.
 */
export default function NotFound() {
  return (
    <Page className="max-w-md items-start justify-center gap-4">
      <p className="text-sm font-medium text-muted-foreground">Chyba 404</p>
      <h1 className="text-3xl font-semibold tracking-tight">Tahle stránka tu není</h1>
      <p className="leading-relaxed text-foreground/75">Adresa je možná překlepnutá, nebo stránka zmizela.</p>
      <Button asChild size="lg" className="rounded-full px-6">
        <a href="/">Na hlavní stránku</a>
      </Button>
    </Page>
  );
}
