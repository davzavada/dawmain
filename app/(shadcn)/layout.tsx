import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Suspense, type ReactNode } from "react";
import { ClerkBridge, NoClerk } from "@/app/(site)/_zdroje/clerk-bridge";
import { LOCALIZATION } from "@/app/(site)/_zdroje/clerk-localization";
import { HINT_SCRIPT } from "@/app/(site)/_zdroje/hint";
import { ZdrojeModals } from "@/app/(site)/_zdroje/modals";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { clerkConfigured } from "@/src/mcp/config";
import { DATABASES } from "@/src/mcp/databases";
import { SiteHeader } from "./_ui/header";
import { AppSidebar } from "./_ui/sidebar";
import "./shadcn.css";

/**
 * The root layout of the pages in the shadcn/ui theme: the home page, the
 * two legal pages, Vlastní soubory and Zotero (the app's components keep
 * their own classes, styled by ./app.css in the theme's colours). Správa
 * still lives under app/(site) with the site's own stylesheet; the two root
 * layouts never share one, and going from one to the other is a full page load.
 *
 * The frame is the same as there: the header across the whole window (with
 * the account control), under it the navigation (a shadcn Sidebar; a sheet
 * on narrow screens) and the page. Clerk wraps the app only when it is
 * configured, the sign-in hint's inline script marks <html> before the first
 * paint (app/(site)/_zdroje/hint.ts), and every page stays static — as in
 * app/(site)/layout.tsx.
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

export default function ShadcnLayout({ children }: { children: ReactNode }) {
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
