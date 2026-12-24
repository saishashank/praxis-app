// The signed-in shell (docs/M7_design.md 2.1, 4.2). This layout is NOT a guard: a layout does not
// re-run on every client navigation, so each page keeps its own requireUser (D-038). It reads the user
// only to choose menu items; without a user it renders the page alone (the page then redirects to
// sign-in). A failure to read the shell data shows a reduced header, never an error page.
import type { ReactNode } from "react";
import { AppShell } from "@/components/shell";
import { signOutAction } from "@/lib/auth/actions";
import { getCurrentUser, type CurrentUser } from "@/lib/auth/session";
import { getConfig } from "@/lib/config/store";
import { mainDb } from "@/lib/db/client";
import { envFor, loadShell, type ShellModel } from "@/lib/ui/loaders/shell";
async function userOrNull(): Promise<CurrentUser | null> {
  try {
    return await getCurrentUser();
  } catch {
    return null;
  }
}

async function shellFor(user: CurrentUser): Promise<ShellModel> {
  try {
    return await loadShell(await envFor({ id: user.id, role: user.role }));
  } catch {
    return {
      state: "empty",
      user: { id: user.id, role: user.role },
      masked: true,
      market: null,
      markets: [],
      bell: { count: 0, topTier: null },
      banners: [{ id: "shell:unavailable", text: "Some header information is unavailable." }],
    };
  }
}

/** D-1919: whether the account menu links the status page (its key is on); a failed read shows no link. */
async function statusLinkOn(): Promise<boolean> {
  try {
    return Number(await getConfig(mainDb(), "proof_status_page")) === 1; // money-float-ok: a flag
  } catch {
    return false;
  }
}

// D-884: `modal` is the @modal slot (the Decision Card popup); empty unless a card link was followed.
export default async function AppLayout({
  children,
  modal,
}: {
  children: ReactNode;
  modal?: ReactNode;
}) {
  const user = await userOrNull();
  if (!user) return <>{children}</>;
  const shell = await shellFor(user);
  const statusLink = await statusLinkOn();
  return (
    <AppShell
      role={user.role}
      market={shell.market}
      markets={shell.markets}
      bell={shell.bell}
      banners={shell.banners}
      signOut={signOutAction}
      account={{ email: user.email, name: user.name }}
      statusLink={statusLink}
    >
      {children}
      {modal}
    </AppShell>
  );
}
