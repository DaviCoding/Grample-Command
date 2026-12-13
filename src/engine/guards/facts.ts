import path from "node:path";
import { composeTarget, type ComposeTarget, type ConfigResult, type DockerInfo, type DockerPort } from "../docker/docker";
import type { FsPort } from "../host/fs";
import type { ResolvedManifest, ResolvedStack } from "../manifest/schema";
import { computeStackState } from "../state";
import type { Mode, StackState } from "../types";
import { parseEnv } from "../util";

export interface EnvFile {
  path: string;
  found: boolean;
  values: Record<string, string>;
  exampleKeys: string[];
}

export interface Facts {
  stack(id: string): ResolvedStack;
  dockerInfo(): Promise<DockerInfo>;
  states(): Promise<Record<string, StackState>>;
  env(stackId: string): EnvFile;
  target(stackId: string, mode: Mode, profiles?: string[]): ComposeTarget;
  config(stackId: string, mode: Mode, profiles?: string[]): Promise<ConfigResult>;
}

export function createFacts(manifest: ResolvedManifest, docker: DockerPort, fs: FsPort): Facts {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, make: () => Promise<T>): Promise<T> => {
    let hit = cache.get(key) as Promise<T> | undefined;
    if (!hit) {
      hit = make();
      cache.set(key, hit);
    }
    return hit;
  };
  const stack = (id: string): ResolvedStack => {
    const s = manifest.stacks.find((x) => x.id === id);
    if (!s) throw new Error(`Stack desconhecida: ${id}`);
    return s;
  };
  const target = (id: string, mode: Mode, profiles: string[] = []) => composeTarget(stack(id), mode, profiles);

  return {
    stack,
    dockerInfo: () => once("info", () => docker.info()),
    states: () =>
      once("states", async () => {
        const names = manifest.stacks.flatMap((s) => s.containers);
        const containers = await docker.containers(names);
        return Object.fromEntries(manifest.stacks.map((s) => [s.id, computeStackState(s, containers)]));
      }),
    env(stackId) {
      const s = stack(stackId);
      const file = path.join(s.cwd, s.envFile);
      const text = fs.read(file);
      const example = fs.read(path.join(s.cwd, ".env.example"));
      return {
        path: file,
        found: text !== null,
        values: text ? parseEnv(text) : {},
        exampleKeys: example ? Object.keys(parseEnv(example)) : [],
      };
    },
    target,
    config: (stackId, mode, profiles = []) =>
      once(`config:${stackId}:${mode}:${profiles.join(",")}`, () => docker.composeConfig(target(stackId, mode, profiles))),
  };
}
