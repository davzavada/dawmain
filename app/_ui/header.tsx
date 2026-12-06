import Link from "next/link";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { clerkConfigured } from "@/src/mcp/config";
import { zoteroConfigured } from "@/src/zotero/config";
import { AccountControl } from "./account";
import { StatusSummary } from "./sources";

/**
 * The sticky bar across the top of every page: the name, on wide screens the
 * one-line summary of the source checks, and the account control at the
 * right end (nothing when Clerk is not configured; Zotero only where the
 * deployment can connect it). Over the home page's bands it takes their
 * colour (--chrome, set by the sidebar's scroll watcher through
 * <html data-band>).
 */
export function SiteHeader() {
  return (
    <header
      data-slot="site-header"
      className="sticky top-0 z-40 flex h-(--header-height) w-full shrink-0 items-center gap-3 border-b border-(--chrome-border) bg-(--chrome) px-3 md:px-4"
    >
      <SidebarTrigger className="text-muted-foreground" aria-label="Navigace" />
      <Link href="/" className="flex min-w-0 items-center gap-2.5 text-[17px] font-semibold tracking-tight">
        <img src="/logo.svg" alt="" width={26} height={26} className="shrink-0 rounded-md" />
        <span className="truncate">
          Dawmain<span className="hidden font-normal text-muted-foreground sm:inline"> – právní rešerše s AI</span>
        </span>
      </Link>
      <div className="ml-auto flex items-center gap-4">
        <StatusSummary />
        {clerkConfigured() ? <AccountControl zotero={zoteroConfigured()} /> : null}
      </div>
    </header>
  );
}
