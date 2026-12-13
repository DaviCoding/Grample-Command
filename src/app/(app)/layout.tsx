import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { pageState } from "@/server/pages";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const state = await pageState();
  if (!state.adminConfigured) redirect("/setup");
  if (!state.authenticated) redirect("/login");
  if (!state.rt.engine) redirect("/setup");
  return <>{children}</>;
}
