import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const MAGIC = Buffer.from("GBK1");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + IV_BYTES;

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

export async function encryptFile(src: string, dst: string, key: Buffer): Promise<void> {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  await pipeline(
    createReadStream(src),
    async function* (source: AsyncIterable<Buffer>) {
      yield MAGIC;
      yield iv;
      for await (const chunk of source) {
        const out = cipher.update(chunk);
        if (out.length) yield out;
      }
      const last = cipher.final();
      if (last.length) yield last;
      yield cipher.getAuthTag();
    },
    createWriteStream(dst),
  );
}

export async function decryptFile(src: string, dst: string, key: Buffer): Promise<void> {
  const { size } = await stat(src);
  if (size < HEADER_BYTES + TAG_BYTES) throw new Error("Arquivo criptografado inválido");
  const handle = await open(src, "r");
  let header: Buffer;
  let tag: Buffer;
  try {
    header = Buffer.alloc(HEADER_BYTES);
    await handle.read(header, 0, HEADER_BYTES, 0);
    tag = Buffer.alloc(TAG_BYTES);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Formato de arquivo criptografado desconhecido");
  const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(MAGIC.length));
  decipher.setAuthTag(tag);
  if (size === HEADER_BYTES + TAG_BYTES) {
    decipher.final();
    await writeFile(dst, "");
    return;
  }
  await pipeline(
    createReadStream(src, { start: HEADER_BYTES, end: size - TAG_BYTES - 1 }),
    decipher,
    createWriteStream(dst),
  );
}
