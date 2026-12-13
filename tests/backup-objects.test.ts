import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryStore, R2Store, type S3Like } from "../src/engine/backup/objects";

const dir = mkdtempSync(path.join(tmpdir(), "gcmd-objects-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Sent {
  name: string;
  input: Record<string, unknown>;
}

function fakeClient(respond: (sent: Sent) => unknown = () => ({})): { client: S3Like; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    client: {
      async send(command: unknown) {
        const c = command as { constructor: { name: string }; input: Record<string, unknown> };
        const s = { name: c.constructor.name, input: c.input };
        sent.push(s);
        return respond(s);
      },
    },
  };
}

describe("MemoryStore", () => {
  it("guarda, copia, lista por prefixo, baixa e exclui", async () => {
    const s = new MemoryStore();
    writeFileSync(path.join(dir, "f.txt"), "conteudo");
    await s.put("a/1", path.join(dir, "f.txt"));
    await s.putText("a/2", "dois");
    await s.putText("b/1", "tres");
    await s.copy("a/1", "c/1");
    expect((await s.list("a/")).map((o) => o.key)).toEqual(["a/1", "a/2"]);
    await s.get("c/1", path.join(dir, "out", "g.txt"));
    expect(readFileSync(path.join(dir, "out", "g.txt"), "utf8")).toBe("conteudo");
    await s.delete(["a/1", "a/2"]);
    expect(await s.list("a/")).toEqual([]);
    await expect(s.copy("nao/existe", "x")).rejects.toThrow(/NoSuchKey/);
  });
});

describe("R2Store", () => {
  it("envia arquivo com tamanho e tipo de conteúdo", async () => {
    const { client, sent } = fakeClient();
    writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(1234, 7));
    const store = new R2Store(client, "database-backups");
    await store.put("daily/x/postgres.dump", path.join(dir, "big.bin"));
    expect(sent[0]!.name).toBe("PutObjectCommand");
    expect(sent[0]!.input).toMatchObject({ Bucket: "database-backups", Key: "daily/x/postgres.dump", ContentLength: 1234, ContentType: "application/octet-stream" });
  });

  it("envia texto com ContentLength em bytes", async () => {
    const { client, sent } = fakeClient();
    await new R2Store(client, "b").putText("m.json", "ação");
    expect(sent[0]!.input).toMatchObject({ ContentLength: Buffer.byteLength("ação"), ContentType: "application/json" });
  });

  it("copia com CopySource codificado", async () => {
    const { client, sent } = fakeClient();
    await new R2Store(client, "database-backups").copy("daily/2026/a b.dump", "weekly/2026/a b.dump");
    expect(sent[0]!.name).toBe("CopyObjectCommand");
    expect(sent[0]!.input).toMatchObject({ Bucket: "database-backups", Key: "weekly/2026/a b.dump", CopySource: "database-backups/daily/2026/a%20b.dump" });
  });

  it("lista com paginação", async () => {
    const pages = [
      { Contents: [{ Key: "p/1", Size: 10, LastModified: new Date(1000) }], IsTruncated: true, NextContinuationToken: "t1" },
      { Contents: [{ Key: "p/2", Size: 20 }], IsTruncated: false },
    ];
    const { client, sent } = fakeClient(() => pages.shift());
    const out = await new R2Store(client, "b").list("p/");
    expect(out).toEqual([
      { key: "p/1", size: 10, lastModified: 1000 },
      { key: "p/2", size: 20, lastModified: null },
    ]);
    expect(sent[0]!.input.ContinuationToken).toBeUndefined();
    expect(sent[1]!.input.ContinuationToken).toBe("t1");
  });

  it("exclui em lotes de 1000 e falha se houver erros", async () => {
    const { client, sent } = fakeClient();
    const keys = Array.from({ length: 2500 }, (_, i) => `k/${i}`);
    await new R2Store(client, "b").delete(keys);
    expect(sent.map((s) => (s.input.Delete as { Objects: unknown[] }).Objects.length)).toEqual([1000, 1000, 500]);
    const failing = fakeClient(() => ({ Errors: [{ Key: "k/1", Code: "AccessDenied" }] }));
    await expect(new R2Store(failing.client, "b").delete(["k/1"])).rejects.toThrow(/AccessDenied/);
  });

  it("baixa o corpo para um arquivo", async () => {
    const { client } = fakeClient(() => ({ Body: Readable.from([Buffer.from("par"), Buffer.from("tes")]) }));
    await new R2Store(client, "b").get("x", path.join(dir, "dl", "x.bin"));
    expect(readFileSync(path.join(dir, "dl", "x.bin"), "utf8")).toBe("partes");
    const empty = fakeClient(() => ({}));
    await expect(new R2Store(empty.client, "b").get("x", path.join(dir, "dl", "y.bin"))).rejects.toThrow(/sem corpo/);
  });
});
