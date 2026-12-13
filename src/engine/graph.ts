import type { DepType } from "./types";

interface Node {
  id: string;
  dependsOn: { stack: string; type: DepType }[];
}

export class CycleError extends Error {
  constructor(public readonly path: string[]) {
    super(`Dependency cycle: ${path.join(" -> ")}`);
    this.name = "CycleError";
  }
}

export function dependencyMap(nodes: Node[], types: DepType[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const n of nodes) map.set(n.id, new Set());
  for (const n of nodes) {
    for (const d of n.dependsOn) {
      if (types.includes(d.type) && map.has(d.stack)) map.get(n.id)!.add(d.stack);
    }
  }
  return map;
}

function topo(ids: string[], deps: Map<string, Set<string>>): string[] {
  const result: string[] = [];
  const state = new Map<string, 1 | 2>();
  const trail: string[] = [];
  const visit = (id: string) => {
    const s = state.get(id);
    if (s === 2) return;
    if (s === 1) {
      const start = trail.indexOf(id);
      throw new CycleError([...trail.slice(start), id]);
    }
    state.set(id, 1);
    trail.push(id);
    for (const d of deps.get(id) ?? []) visit(d);
    trail.pop();
    state.set(id, 2);
    result.push(id);
  };
  for (const id of ids) visit(id);
  return result;
}

export function hardOrder(nodes: Node[]): string[] {
  return topo(
    nodes.map((n) => n.id),
    dependencyMap(nodes, ["hard"]),
  );
}

export function fullOrder(nodes: Node[]): string[] {
  const ids = nodes.map((n) => n.id);
  const deps = dependencyMap(nodes, ["hard"]);
  topo(ids, deps);
  for (const n of nodes) {
    for (const d of n.dependsOn) {
      if (d.type !== "soft" || !deps.has(d.stack) || d.stack === n.id) continue;
      const next = new Map([...deps].map(([k, v]) => [k, new Set(v)] as const));
      next.get(n.id)!.add(d.stack);
      try {
        topo(ids, next);
        deps.get(n.id)!.add(d.stack);
      } catch (e) {
        if (!(e instanceof CycleError)) throw e;
      }
    }
  }
  return topo(ids, deps);
}

export function transitive(
  nodes: Node[],
  from: string,
  direction: "dependencies" | "dependents",
  types: DepType[],
): string[] {
  const forward = dependencyMap(nodes, types);
  let edges = forward;
  if (direction === "dependents") {
    edges = new Map(nodes.map((n) => [n.id, new Set<string>()]));
    for (const [id, deps] of forward) for (const d of deps) edges.get(d)!.add(id);
  }
  const seen = new Set<string>();
  const queue = [...(edges.get(from) ?? [])];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id) || id === from) continue;
    seen.add(id);
    for (const next of edges.get(id) ?? []) queue.push(next);
  }
  const order = fullOrder(nodes);
  return order.filter((id) => seen.has(id));
}
