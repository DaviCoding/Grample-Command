import type { DockerPort } from "../docker/docker";
import type { FsPort } from "../host/fs";
import type { Profile } from "../host/profile";
import type { ResolvedManifest } from "../manifest/schema";
import type { ActionKind, ActionRequest, Finding } from "../types";
import type { Facts } from "./facts";

export interface BackupStatus {
  enabled: boolean;
  configured: boolean;
  requireRecentMs: number;
  lastSuccessAt: number | null;
  now: number;
}

export interface GuardContext {
  manifest: ResolvedManifest;
  profile: Profile;
  action: ActionRequest;
  targets: string[];
  docker: DockerPort;
  fs: FsPort;
  facts: Facts;
  backup?: BackupStatus;
}

export interface Guard {
  id: string;
  title: string;
  kinds: ActionKind[];
  run(ctx: GuardContext): Promise<Finding[]> | Finding[];
}
