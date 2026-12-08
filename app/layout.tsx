import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense, type ReactNode } from "react";
import { ClerkBridge, NoClerk } from "@/app/_zdroje/clerk-bridge";
import { LOCALIZATION } from "@/app/_zdroje/clerk-localization";
import { HINT_SCRIPT } from "@/app/_zdroje/hint";
import { ZdrojeModals } from "@/app/_zdroje/modals";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { clerkConfigured } from "@/src/mcp/config";
import { DATABASES } from "@/src/mcp/databases";
import { SiteHeader } from "./_ui/header";
import { AppSidebar } from "./_ui/sidebar";
import "./shadcn.css";

/**
 * The root layout of every page: the home page, the two legal pages,
 * Vlastní soubory, Zotero and Správa, all in the shadcn/ui theme (the app's
 * components keep their own classes, styled by ./app.css in the theme's
 * colours).
 *
 * The frame: the header across the whole window (with the account control),
 * under it the navigation (a shadcn Sidebar; a sheet on narrow screens) and
 * the page. Clerk wraps the whole app so the header can show who is signed
 * in everywhere — but only when it is configured: without keys
 * ClerkProvider would throw (or start keyless mode), so the site then
 * renders without it and the account control stays hidden.
 *
 * Every page is static: built once, served from Next's cache, nothing on the
 * server runs for a visit (the source checks, the summary and the Zotero
 * status are fetched by the browser afterwards). What differs for a
 * signed-in user is applied before the first paint by the sign-in hint's
 * inline script in <head> (app/_zdroje/hint.ts) — it marks <html>, which is
 * why <html> does not warn about attributes React did not render — so the
 * page does not change shape when Clerk loads.
 */

// Self-hosted by next/font at build time: the browser never asks Google.
const geist = Geist({ subsets: ["latin", "latin-ext"], variable: "--font-geist-sans" });
const geistMono = Geist_Mono({ subsets: ["latin", "latin-ext"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: "Dawmain - MCP server",
  description: "MCP server pro české, slovenské a unijní právní rešerše v oficiálních databázích.",
};

/** Matches the top of the logo's dawn sky - tints mobile browser chrome. */
export const viewport: Viewport = { themeColor: "#0E1938" };

export default function RootLayout({ children }: { children: ReactNode }) {
  const clerk = clerkConfigured();
  const page = (
    <>
      {clerk ? <ClerkBridge /> : <NoClerk />}
      {/* clip, not hidden: the header stays sticky; the sun's glow and the bands' left ends are cut at the window's edges. */}
      {/* Starts as a strip of icons on wide screens: the page is one column and its first screen says it all. The header's button opens it. */}
      <SidebarProvider defaultOpen={false} className="flex-col overflow-x-clip">
        <SiteHeader />
        <div className="flex flex-1">
          <AppSidebar sourceCount={DATABASES.filter((db) => db.group !== "Pro").length} />
          <SidebarInset>{children}</SidebarInset>
        </div>
      </SidebarProvider>
      {/* Old ?soubory= and ?zotero= links lead to their pages; useSearchParams needs its own Suspense boundary on static pages. */}
      <Suspense fallback={null}>
        <ZdrojeModals />
      </Suspense>
    </>
  );
  return (
    <html lang="cs" className={`${geist.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <head>{clerk ? <script dangerouslySetInnerHTML={{ __html: HINT_SCRIPT }} /> : null}</head>
      <body className="font-sans">
        {clerk ? (
          <ClerkProvider afterSignOutUrl="/" localization={LOCALIZATION}>
            {page}
          </ClerkProvider>
        ) : (
          page
        )}
      </body>
    </html>
  );
}
