import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDevOnly, manifestSchema, type ResolvedManifest, type ResolvedStack } from "./schema";
import { CycleError, hardOrder } from "../graph";

export class ManifestError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid manifest:\n- ${issues.join("\n- ")}`);
    this.name = "ManifestError";
  }
}

export interface ResolveOptions {
  root?: string;
  dirs?: Record<string, string>;
}

export function parseManifest(raw: unknown, options: ResolveOptions = {}): ResolvedManifest {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ManifestError(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  }
  const manifest = parsed.data;
  const root = options.root ?? manifest.root;
  if (!root) throw new ManifestError(["root: defina 'root' no manifesto, em command.config.json ou via GRAMPLE_ROOT"]);

  const issues: string[] = [];
  const ids = new Set<string>();
  for (const s of manifest.stacks) {
    if (ids.has(s.id)) issues.push(`stacks: id duplicado '${s.id}'`);
    ids.add(s.id);
  }
  const names = new Map<string, string>();
  for (const s of manifest.stacks) {
    for (const c of s.containers) {
      const owner = names.get(c);
      if (owner) issues.push(`containers: '${c}' aparece em '${owner}' e '${s.id}'`);
      names.set(c, s.id);
    }
  }
  for (const s of manifest.stacks) {
    for (const d of s.dependsOn) {
      if (!ids.has(d.stack)) issues.push(`${s.id}.dependsOn: stack desconhecida '${d.stack}'`);
      else if (d.stack === s.id) issues.push(`${s.id}.dependsOn: dependência de si mesma`);
      else if (d.containers) {
        const target = manifest.stacks.find((x) => x.id === d.stack)!;
        for (const c of d.containers) {
          if (!target.containers.includes(c)) issues.push(`${s.id}.dependsOn: '${c}' não pertence a '${d.stack}'`);
        }
      }
    }
  }
  // Em servidor a stack só de dev some do manifesto; nada que exista em prod pode apontar para ela.
  const devOnly = new Set(manifest.stacks.filter(isDevOnly).map((s) => s.id));
  for (const s of manifest.stacks) {
    if (devOnly.has(s.id)) continue;
    for (const d of s.dependsOn) if (devOnly.has(d.stack)) issues.push(`${s.id}.dependsOn: '${d.stack}' só existe em dev`);
  }
  for (const rule of manifest.sharedEnv) for (const id of rule.stacks) if (devOnly.has(id)) issues.push(`sharedEnv ${rule.key}: '${id}' só existe em dev`);
  for (const t of manifest.tools) if (devOnly.has(t.stack)) issues.push(`tools ${t.id}: '${t.stack}' só existe em dev`);
  for (const id of manifest.maintenance ? [manifest.maintenance.page, ...manifest.maintenance.fullStop] : []) {
    if (devOnly.has(id)) issues.push(`maintenance: '${id}' só existe em dev`);
  }
  for (const rule of manifest.sharedEnv) {
    for (const id of rule.stacks) if (!ids.has(id)) issues.push(`sharedEnv ${rule.key}: stack desconhecida '${id}'`);
  }
  const toolIds = new Set<string>();
  for (const t of manifest.tools) {
    if (toolIds.has(t.id)) issues.push(`tools: id duplicado '${t.id}'`);
    toolIds.add(t.id);
    const owner = manifest.stacks.find((x) => x.id === t.stack);
    if (!owner) issues.push(`tools ${t.id}: stack desconhecida '${t.stack}'`);
    else if (!owner.optionalProfiles.includes(t.profile)) issues.push(`tools ${t.id}: profile '${t.profile}' não está em optionalProfiles de '${t.stack}'`);
  }
  if (manifest.maintenance) {
    const mt = manifest.maintenance;
    if (!ids.has(mt.page)) issues.push(`maintenance.page: stack desconhecida '${mt.page}'`);
    if (new Set(mt.fullStop).size !== mt.fullStop.length) issues.push("maintenance.fullStop: stack repetida");
    for (const id of mt.fullStop) {
      if (!ids.has(id)) issues.push(`maintenance.fullStop: stack desconhecida '${id}'`);
      else if (id === mt.page) issues.push("maintenance.fullStop não pode incluir a própria página de manutenção");
    }
  }
  if (issues.length === 0) {
    try {
      hardOrder(manifest.stacks);
    } catch (e) {
      if (e instanceof CycleError) issues.push(`dependsOn: ${e.message}`);
      else throw e;
    }
  }
  const absRoot = path.resolve(root);
  const stacks: ResolvedStack[] = manifest.stacks.map((s) => {
    const override = options.dirs?.[s.id];
    const cwd = path.resolve(absRoot, override ?? s.dir);
    if (!override) {
      const rel = path.relative(absRoot, cwd);
      if (rel.startsWith("..") || path.isAbsolute(rel)) issues.push(`${s.id}.dir: '${s.dir}' sai de root`);
    }
    return { ...s, cwd };
  });
  if (issues.length) throw new ManifestError(issues);
  return { ...manifest, root: absRoot, stacks };
}

export async function loadManifest(file: string, options: ResolveOptions = {}): Promise<ResolvedManifest> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new ManifestError([`não foi possível ler ${file}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ManifestError([`${file}: JSON inválido (${(e as Error).message})`]);
  }
  return parseManifest(raw, options);
}
