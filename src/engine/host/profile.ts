import { existsSync, readFileSync } from "node:fs";
import type { Mode, Role } from "../types";

export interface HostProbe {
  platform: NodeJS.Platform;
  arch: string;
  exists(path: string): boolean;
  read(path: string): string | null;
  env: Record<string, string | undefined>;
}

export function realProbe(): HostProbe {
  return {
    platform: process.platform,
    arch: process.arch,
    exists: (p) => existsSync(p),
    read: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
    env: process.env,
  };
}

export type OsName = "linux" | "windows" | "macos" | "other";

export interface HostInfo {
  os: OsName;
  arch: string;
  runtime: "host" | "container";
  wsl: boolean;
}

export interface Profile {
  id: string;
  role: Role;
  roleSource: "override" | "detected";
  host: HostInfo;
  allowedModes: Mode[];
  discouragedModes: Mode[];
}

const OS_BY_PLATFORM: Partial<Record<NodeJS.Platform, OsName>> = {
  linux: "linux",
  win32: "windows",
  darwin: "macos",
};

export function detectHost(probe: HostProbe = realProbe()): HostInfo {
  const os = OS_BY_PLATFORM[probe.platform] ?? "other";
  let runtime: HostInfo["runtime"] = "host";
  let wsl = false;
  if (os === "linux") {
    const cgroup = probe.read("/proc/1/cgroup") ?? "";
    if (probe.exists("/.dockerenv") || /docker|kubepods|containerd/i.test(cgroup)) runtime = "container";
    const version = probe.read("/proc/version") ?? "";
    wsl = Boolean(probe.env.WSL_DISTRO_NAME) || /microsoft/i.test(version);
  }
  return { os, arch: probe.arch, runtime, wsl };
}

export interface ProfileOptions {
  role?: Role;
  allowDevOnServer?: boolean;
}

export function resolveProfile(host: HostInfo, options: ProfileOptions = {}): Profile {
  const detected: Role = host.os === "linux" && !host.wsl ? "server" : "dev";
  const role = options.role ?? detected;
  const prefix = host.wsl ? "wsl" : host.os;
  const allowedModes: Mode[] = role === "server" ? (options.allowDevOnServer ? ["prod", "dev"] : ["prod"]) : ["dev", "prod"];
  const discouragedModes: Mode[] = role === "dev" ? ["prod"] : options.allowDevOnServer ? ["dev"] : [];
  return {
    id: `${prefix}-${role}`,
    role,
    roleSource: options.role ? "override" : "detected",
    host,
    allowedModes,
    discouragedModes,
  };
}
