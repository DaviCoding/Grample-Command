import { cookies } from "next/headers";
import { SESSION_COOKIE, verifySession } from "./auth";
import { getRuntime, type CommandRuntime } from "./runtime";

export interface PageState {
  rt: CommandRuntime;
  adminConfigured: boolean;
  authenticated: boolean;
}

export async function pageState(): Promise<PageState> {
  const rt = await getRuntime();
  const adminConfigured = rt.auth.isConfigured();
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const authenticated =
    adminConfigured && Boolean(token) && verifySession(rt.auth.secret(), token!, Date.now(), rt.auth.passwordVersion()) !== null;
  return { rt, adminConfigured, authenticated };
}
