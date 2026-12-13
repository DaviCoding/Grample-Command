import type { Plan } from "../src/engine/plan/planner";
import type { Finding, StackState } from "../src/engine/types";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const wrap = (code: number) => (text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);

export const c = {
  red: wrap(31),
  green: wrap(32),
  yellow: wrap(33),
  cyan: wrap(36),
  dim: wrap(2),
  bold: wrap(1),
};

export function printFindings(findings: Finding[]): void {
  if (findings.length === 0) {
    console.log(c.green("✔ Nenhuma restrição encontrada"));
    return;
  }
  for (const f of findings) {
    const mark = f.severity === "block" ? c.red("✖ bloqueio") : c.yellow("⚠ aviso   ");
    const where = f.stack ? c.cyan(`[${f.stack}] `) : "";
    console.log(`${mark} ${where}${f.message} ${c.dim(`(${f.guard})`)}`);
    if (f.hint) console.log(`           ${c.dim(`→ ${f.hint}`)}`);
  }
}

export function printPlan(plan: Plan): void {
  if (plan.steps.length === 0) {
    console.log(c.dim("Sem passos a executar."));
    return;
  }
  console.log(c.bold(`Plano (${plan.action.kind}, modo ${plan.action.mode}): ${plan.targets.join(" → ")}`));
  plan.steps.forEach((s, i) => console.log(`  ${String(i + 1).padStart(2)}. ${s.label}`));
}

const STATUS_COLOR: Record<string, (t: string) => string> = {
  up: c.green,
  starting: c.yellow,
  partial: c.yellow,
  unhealthy: c.red,
  down: c.dim,
};

export function printStates(states: Record<string, StackState>): void {
  const rows = Object.values(states);
  if (rows.length === 0) return;
  for (const s of rows) {
    const color = STATUS_COLOR[s.status] ?? ((t: string) => t);
    console.log(`  ${s.id.padEnd(10)} ${color(s.status.padEnd(10))} ${s.mode ? c.cyan(s.mode) : c.dim("-")}`);
  }
}

export function isBuildNoise(line: string): boolean {
  if (line.trim() === "") return true;
  return /^#\d+\s/.test(line) && !/error|failed|warn/i.test(line);
}
