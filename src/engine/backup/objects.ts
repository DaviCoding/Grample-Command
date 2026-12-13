import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { R2Credentials } from "./config";

export interface StoredObject {
  key: string;
  size: number;
  lastModified: number | null;
}

export interface ObjectStore {
  put(key: string, file: string, contentType?: string): Promise<void>;
  putText(key: string, body: string, contentType?: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  list(prefix: string): Promise<StoredObject[]>;
  delete(keys: string[]): Promise<void>;
  get(key: string, file: string): Promise<void>;
}

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();

  async put(key: string, file: string): Promise<void> {
    this.objects.set(key, await readFile(file));
  }

  async putText(key: string, body: string): Promise<void> {
    this.objects.set(key, Buffer.from(body, "utf8"));
  }

  async copy(from: string, to: string): Promise<void> {
    const src = this.objects.get(from);
    if (!src) throw new Error(`NoSuchKey: ${from}`);
    this.objects.set(to, Buffer.from(src));
  }

  async list(prefix: string): Promise<StoredObject[]> {
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, body]) => ({ key, size: body.length, lastModified: null }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  async delete(keys: string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
  }

  async get(key: string, file: string): Promise<void> {
    const body = this.objects.get(key);
    if (!body) throw new Error(`NoSuchKey: ${key}`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
}

export interface S3Like {
  send(command: unknown): Promise<unknown>;
}

interface ListPage {
  Contents?: { Key?: string; Size?: number; LastModified?: Date }[];
  IsTruncated?: boolean;
  NextContinuationToken?: string;
}

interface DeleteResult {
  Errors?: { Key?: string; Code?: string; Message?: string }[];
}

export class R2Store implements ObjectStore {
  constructor(
    private readonly client: S3Like,
    private readonly bucket: string,
  ) {}

  async put(key: string, file: string, contentType = "application/octet-stream"): Promise<void> {
    const { size } = await stat(file);
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: createReadStream(file), ContentLength: size, ContentType: contentType }),
    );
  }

  async putText(key: string, body: string, contentType = "application/json"): Promise<void> {
    const buffer = Buffer.from(body, "utf8");
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: buffer, ContentLength: buffer.length, ContentType: contentType }),
    );
  }

  async copy(from: string, to: string): Promise<void> {
    const source = `${this.bucket}/${from.split("/").map(encodeURIComponent).join("/")}`;
    await this.client.send(new CopyObjectCommand({ Bucket: this.bucket, Key: to, CopySource: source }));
  }

  async list(prefix: string): Promise<StoredObject[]> {
    const out: StoredObject[] = [];
    let token: string | undefined;
    do {
      const page = (await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      )) as ListPage;
      for (const o of page.Contents ?? []) {
        if (o.Key) out.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ? o.LastModified.getTime() : null });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  }

  async delete(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      const chunk = keys.slice(i, i + 1000);
      const res = (await this.client.send(
        new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true } }),
      )) as DeleteResult;
      if (res.Errors?.length) {
        throw new Error(`Falha ao excluir ${res.Errors.length} objeto(s): ${res.Errors[0]?.Key} (${res.Errors[0]?.Code})`);
      }
    }
  }

  async get(key: string, file: string): Promise<void> {
    const res = (await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))) as { Body?: unknown };
    if (!(res.Body instanceof Readable)) throw new Error(`Resposta sem corpo para ${key}`);
    await mkdir(path.dirname(file), { recursive: true });
    await pipeline(res.Body, createWriteStream(file));
  }
}

export function createR2Store(credentials: R2Credentials): R2Store {
  const client = new S3Client({
    region: "auto",
    forcePathStyle: true,
    endpoint: credentials.endpoint,
    credentials: { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return new R2Store(client, credentials.bucket);
}
