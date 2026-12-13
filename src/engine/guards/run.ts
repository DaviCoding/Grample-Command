import type { Finding } from "../types";
import type { Guard, GuardContext } from "./types";

export interface GuardReport {
  findings: Finding[];
  blocked: boolean;
}

export async function runGuards(guards: Guard[], ctx: GuardContext): Promise<GuardReport> {
  const findings: Finding[] = [];
  for (const guard of guards) {
    if (!guard.kinds.includes(ctx.action.kind)) continue;
    try {
      findings.push(...(await guard.run(ctx)));
    } catch (e) {
      findings.push({ guard: guard.id, severity: "block", message: `A verificação falhou: ${(e as Error).message}` });
    }
  }
  findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "block" ? -1 : 1));
  return { findings, blocked: findings.some((f) => f.severity === "block") };
}
