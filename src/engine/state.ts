import type { ContainerState, Mode, StackState, StackStatus } from "./types";
import type { ResolvedStack } from "./manifest/schema";

function baseName(file: string): string {
  const parts = file.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] ?? file;
}

function absent(name: string): ContainerState {
  return { name, exists: false, status: "missing", health: null, exitCode: null, configFiles: [], image: null };
}

export function detectMode(containers: ContainerState[]): Mode | null {
  for (const c of containers) {
    const names = c.configFiles.map(baseName);
    if (names.includes("compose.dev.yml")) return "dev";
    if (names.includes("compose.prod.yml")) return "prod";
  }
  return null;
}

export function computeStackState(stack: ResolvedStack, all: Record<string, ContainerState>): StackState {
  const own = stack.containers.map((n) => all[n] ?? absent(n));
  const running = own.filter((c) => c.status === "running");
  let status: StackStatus;
  if (running.length === 0) status = "down";
  else if (running.length < own.length) status = "partial";
  else if (own.some((c) => c.health === "unhealthy")) status = "unhealthy";
  else if (own.some((c) => c.health === "starting")) status = "starting";
  else status = "up";
  return {
    id: stack.id,
    status,
    healthy: status === "up",
    mode: detectMode(own.filter((c) => c.exists)),
    containers: Object.fromEntries(own.map((c) => [c.name, c])),
  };
}

export function containersReady(states: ContainerState[]): boolean {
  return states.every((c) => c.status === "running" && (c.health === null || c.health === "healthy"));
}
