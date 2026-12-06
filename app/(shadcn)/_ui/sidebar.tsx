"use client";

import { BookOpen, FolderOpen, List, Lock, type LucideIcon, Plug, Sparkles, Zap } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type MouseEvent } from "react";
import { avatarColor, initials } from "@/app/(site)/_zdroje/format";
import { useZdroje } from "@/app/(site)/_zdroje/store";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import type { LibrarySummary } from "@/src/files/web-types";

/**
 * The navigation as a shadcn Sidebar under the header: a column on wide
 * screens (it folds to icons), a sheet behind the header's button on narrow
 * ones. On the home page the entry of the section in view is highlighted as
 * you scroll, and <html> is marked with the band under the header, as
 * app/(site)/_nav.tsx does. Signed in, "Moje zdroje" lists the user's
 * libraries (the pages under /soubory) and marks the one that is open.
 */

const SECTIONS: Array<{ id: string; label: string; icon: LucideIcon }> = [
  { id: "uvod", label: "Úvod", icon: Sparkles },
  { id: "zdroje", label: "Zdroje", icon: List },
  { id: "pripojeni", label: "Jak se připojit", icon: Plug },
  { id: "umi", label: "Co umí", icon: Zap },
];

const LEGAL: Array<{ href: string; label: string; icon: LucideIcon }> = [
  { href: "/podminky", label: "Podmínky užití", icon: BookOpen },
  { href: "/soukromi", label: "Ochrana osobních údajů", icon: Lock },
];

/** A section counts as "in view" once its top passes this line. */
const SPY_OFFSET = 140;

/** Which of the home page's bands is under the header, if any: marked on <html> as data-band, so the header takes its colour. */
function markBand() {
  const root = document.documentElement;
  const line = document.querySelector('[data-slot="site-header"]')?.getBoundingClientRect().bottom ?? 0;
  let band: string | null = null;
  for (const name of ["dawn", "dusk"]) {
    const el = document.querySelector(`.band-${name}`);
    if (el && el.getBoundingClientRect().top < line) band = name;
  }
  if (band) root.dataset.band = band;
  else delete root.dataset.band;
}

function useActiveSection(enabled: boolean): string | null {
  const [active, setActive] = useState<string>(SECTIONS[0].id);
  useEffect(() => {
    if (!enabled) {
      delete document.documentElement.dataset.band;
      return;
    }
    function update() {
      let current = SECTIONS[0].id;
      for (const { id } of SECTIONS) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= SPY_OFFSET) current = id;
      }
      // The last section may be too short to ever reach the line.
      if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4) current = SECTIONS[SECTIONS.length - 1].id;
      setActive(current);
      markBand();
    }
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [enabled]);
  return enabled ? active : null;
}

/** A team's mark: its logo, or its initials on a stable colour. */
function TeamMark({ team }: { team: LibrarySummary }) {
  if (team.logoUrl) return <img src={team.logoUrl} alt="" width={16} height={16} className="size-4 shrink-0 rounded-[4px]" />;
  return (
    <span
      className="flex size-4 shrink-0 items-center justify-center rounded-[4px] text-[8px] font-semibold text-white"
      style={{ background: avatarColor(team.id) }}
      aria-hidden="true"
    >
      {initials(team.name)}
    </span>
  );
}

/**
 * "Moje zdroje": Osobní soubory and one entry per team library the user is
 * a member of. Until Clerk loads, the group as the sign-in hint expects it
 * (shadcn.css shows it only to the remembered signed-in).
 */
function OwnSources({ pathname, onGo }: { pathname: string; onGo: () => void }) {
  const { auth, summary } = useZdroje();
  if (auth !== "loading" && auth !== "signed_in") return null;
  const libraries = auth === "signed_in" && summary?.state === "ok" ? summary.libraries : [];
  const personal = libraries.find((l) => l.kind === "user");
  const teams = libraries.filter((l) => l.kind === "org");
  // /soubory and /soubory/osobni are the personal library; /soubory/<handle> a team's.
  const open = /^\/soubory(?:\/([^/]+))?/.exec(pathname);
  const handle = open ? decodeURIComponent(open[1] ?? "osobni") : null;
  return (
    <SidebarGroup className={auth === "loading" ? "hint-in" : undefined}>
      <SidebarGroupLabel>Moje zdroje</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={handle === "osobni"} tooltip="Osobní soubory">
              <Link href="/soubory" onClick={onGo}>
                <FolderOpen />
                <span>Osobní soubory</span>
              </Link>
            </SidebarMenuButton>
            {personal?.counts ? <SidebarMenuBadge>{personal.counts.total}</SidebarMenuBadge> : null}
          </SidebarMenuItem>
          {teams.map((team) => (
            <SidebarMenuItem key={team.id}>
              <SidebarMenuButton asChild isActive={handle === team.handle} tooltip={team.name} className={team.pro ? undefined : "opacity-60"}>
                <Link href={`/soubory/${encodeURIComponent(team.handle)}`} onClick={onGo}>
                  <TeamMark team={team} />
                  <span>{team.name}</span>
                </Link>
              </SidebarMenuButton>
              {team.counts ? <SidebarMenuBadge>{team.counts.total}</SidebarMenuBadge> : null}
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  );
}

export function AppSidebar({ sourceCount }: { sourceCount: number }) {
  const pathname = usePathname();
  const home = pathname === "/";
  const active = useActiveSection(home);
  const { setOpenMobile } = useSidebar();
  const close = () => setOpenMobile(false);
  // Úvod is the top of the page, not the #uvod anchor.
  const hrefOf = (id: string) => (id === SECTIONS[0].id ? "/" : `/#${id}`);
  const onSection = (id: string) => (e: MouseEvent) => {
    close();
    if (id === SECTIONS[0].id && home) {
      e.preventDefault();
      window.scrollTo({ top: 0 });
      if (window.location.hash) history.replaceState(history.state, "", "/");
    }
  };

  return (
    <Sidebar collapsible="icon" className="top-(--header-height) h-[calc(100svh-var(--header-height))]!">
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {SECTIONS.map(({ id, label, icon: Icon }) => (
                <SidebarMenuItem key={id}>
                  <SidebarMenuButton asChild isActive={active === id} tooltip={label}>
                    <Link href={hrefOf(id)} onClick={onSection(id)}>
                      <Icon />
                      <span>{label}</span>
                    </Link>
                  </SidebarMenuButton>
                  {id === "zdroje" ? <SidebarMenuBadge>{sourceCount}</SidebarMenuBadge> : null}
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        <OwnSources pathname={pathname} onGo={close} />
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {LEGAL.map(({ href, label, icon: Icon }) => (
            <SidebarMenuItem key={href}>
              <SidebarMenuButton asChild size="sm" isActive={pathname === href} tooltip={label} className="text-muted-foreground">
                <Link href={href} onClick={close}>
                  <Icon />
                  <span>{label}</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
