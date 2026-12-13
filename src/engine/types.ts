export type Mode = "dev" | "prod";
export type DepType = "hard" | "soft";
export type Role = "server" | "dev";
export type Severity = "block" | "warn";

export interface Finding {
  guard: string;
  severity: Severity;
  message: string;
  stack?: string;
  hint?: string;
}

export interface ContainerState {
  name: string;
  exists: boolean;
  status: string;
  health: string | null;
  exitCode: number | null;
  configFiles: string[];
  image: string | null;
}

export type StackStatus = "down" | "partial" | "starting" | "unhealthy" | "up";

export interface StackState {
  id: string;
  status: StackStatus;
  healthy: boolean;
  mode: Mode | null;
  containers: Record<string, ContainerState>;
}

export type ActionKind = "up" | "deploy" | "down" | "restart" | "switch-mode" | "status" | "maintenance-on" | "maintenance-off";

export interface ActionRequest {
  kind: ActionKind;
  stacks: string[] | "all";
  mode: Mode;
  withDeps?: boolean;
  withDependents?: boolean;
  profiles?: string[];
  removeVolumes?: boolean;
}
