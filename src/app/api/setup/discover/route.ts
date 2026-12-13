import { statSync } from "node:fs";
import path from "node:path";
import { fail, json, protectedRoute, readJson } from "@/server/http";
import { rootSchema } from "@/server/schemas";
import { discoverStacks, readManifest } from "@/server/setup";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = protectedRoute(async (request, _context, rt) => {
  const body = await readJson(request, rootSchema);
  if ("response" in body) return body.response;
  const root = path.resolve(body.data.root);
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return fail(400, `A pasta não existe: ${root}`);
  const manifest = readManifest(rt.home.manifestFile);
  return json({ root, candidates: discoverStacks(root, manifest.stacks) });
});
