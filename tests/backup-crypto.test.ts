import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decryptFile, encryptFile, sha256File } from "../src/engine/backup/crypto";
import { resolveEncryptionKey, resolveR2 } from "../src/engine/backup/config";

const dir = mkdtempSync(path.join(tmpdir(), "gcmd-crypto-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const key = randomBytes(32);
const file = (name: string) => path.join(dir, name);

describe("criptografia de backups", () => {
  it("faz ida e volta de um arquivo grande", async () => {
    const data = randomBytes(1_500_000);
    writeFileSync(file("a.bin"), data);
    await encryptFile(file("a.bin"), file("a.enc"), key);
    expect(readFileSync(file("a.enc")).subarray(0, 4).toString()).toBe("GBK1");
    expect(readFileSync(file("a.enc")).length).toBe(data.length + 4 + 12 + 16);
    expect(readFileSync(file("a.enc")).includes(data.subarray(0, 64))).toBe(false);
    await decryptFile(file("a.enc"), file("a.out"), key);
    expect(readFileSync(file("a.out")).equals(data)).toBe(true);
  });

  it("arquivo vazio também faz ida e volta", async () => {
    writeFileSync(file("e.bin"), "");
    await encryptFile(file("e.bin"), file("e.enc"), key);
    await decryptFile(file("e.enc"), file("e.out"), key);
    expect(readFileSync(file("e.out")).length).toBe(0);
  });

  it("detecta adulteração e chave errada", async () => {
    writeFileSync(file("t.bin"), randomBytes(5000));
    await encryptFile(file("t.bin"), file("t.enc"), key);
    const bytes = readFileSync(file("t.enc"));
    bytes[100] = bytes[100]! ^ 0xff;
    writeFileSync(file("t-bad.enc"), bytes);
    await expect(decryptFile(file("t-bad.enc"), file("t-bad.out"), key)).rejects.toThrow();
    await expect(decryptFile(file("t.enc"), file("t-key.out"), randomBytes(32))).rejects.toThrow();
  });

  it("rejeita arquivos que não são do formato", async () => {
    writeFileSync(file("x.enc"), Buffer.alloc(64, 1));
    await expect(decryptFile(file("x.enc"), file("x.out"), key)).rejects.toThrow(/desconhecido/);
    writeFileSync(file("short.enc"), "curto");
    await expect(decryptFile(file("short.enc"), file("short.out"), key)).rejects.toThrow(/inválido/);
  });

  it("sha256 de arquivo", async () => {
    writeFileSync(file("abc.txt"), "abc");
    expect(await sha256File(file("abc.txt"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("lê credenciais e chave do ambiente", () => {
    expect(resolveR2({})).toBeNull();
    expect(resolveR2({ BACKUP_R2_ACCOUNT_ID: "acc", BACKUP_R2_ACCESS_KEY_ID: "k" })).toBeNull();
    expect(resolveR2({ BACKUP_R2_ACCOUNT_ID: "acc", BACKUP_R2_ACCESS_KEY_ID: "k", BACKUP_R2_SECRET_ACCESS_KEY: "s" })).toEqual({
      accountId: "acc",
      accessKeyId: "k",
      secretAccessKey: "s",
      bucket: "database-backups",
      endpoint: "https://acc.r2.cloudflarestorage.com",
    });
    expect(resolveR2({ BACKUP_R2_ACCOUNT_ID: "a", BACKUP_R2_ACCESS_KEY_ID: "k", BACKUP_R2_SECRET_ACCESS_KEY: "s", BACKUP_R2_BUCKET: "outro", BACKUP_R2_ENDPOINT: "http://x" })).toMatchObject({ bucket: "outro", endpoint: "http://x" });
    expect(resolveEncryptionKey({})).toBeNull();
    expect(resolveEncryptionKey({ BACKUP_ENCRYPTION_KEY: key.toString("base64") })?.equals(key)).toBe(true);
    expect(() => resolveEncryptionKey({ BACKUP_ENCRYPTION_KEY: "curta" })).toThrow(/32 bytes/);
  });
});
