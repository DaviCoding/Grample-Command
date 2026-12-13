import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Home } from "./home";

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number }) => Promise<Buffer>;

export const SESSION_COOKIE = "command_session";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 12;

const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scryptAsync(password, Buffer.from(salt, "base64"), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const b64 = (buf: Buffer) => buf.toString("base64url");

export interface SessionPayload {
  sub: "admin";
  iat: number;
  exp: number;
  pv: string;
}

export function signSession(secret: Buffer, passwordVersion: string, now: number, ttlMs = SESSION_TTL_MS): string {
  const payload: SessionPayload = { sub: "admin", iat: now, exp: now + ttlMs, pv: passwordVersion };
  const body = b64(Buffer.from(JSON.stringify(payload)));
  const sig = b64(createHmac("sha256", secret).update(body).digest());
  return `${body}.${sig}`;
}

export function verifySession(secret: Buffer, token: string, now: number, passwordVersion?: string): SessionPayload | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionPayload;
    if (payload.sub !== "admin" || typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (passwordVersion !== undefined && payload.pv !== passwordVersion) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

export function sessionCookie(value: string, secure: boolean, maxAgeSec = SESSION_TTL_MS / 1000): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

export function clearedCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function isSecureRequest(request: Request, env: Record<string, string | undefined> = process.env): boolean {
  if (env.COMMAND_COOKIE_SECURE === "1") return true;
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded) return forwarded.split(",")[0]!.trim() === "https";
  return new URL(request.url).protocol === "https:";
}

export function sameOrigin(request: Request): boolean {
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      return host !== null && new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  const site = request.headers.get("sec-fetch-site");
  return site === "same-origin" || site === "none";
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(key, recent);
    if (recent.length >= this.max) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((recent[0]! + this.windowMs - now) / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  fail(key: string): void {
    this.hits.set(key, [...(this.hits.get(key) ?? []), this.now()]);
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

interface AuthFile {
  passwordHash: string;
  createdAt: number;
}

export class AuthStore {
  private cachedSecret: Buffer | null = null;

  constructor(
    private readonly home: Home,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  private read(): AuthFile | null {
    try {
      return JSON.parse(readFileSync(this.home.authFile, "utf8")) as AuthFile;
    } catch {
      return null;
    }
  }

  isConfigured(): boolean {
    return this.read() !== null;
  }

  async setPassword(password: string): Promise<void> {
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres`);
    const file: AuthFile = { passwordHash: await hashPassword(password), createdAt: Date.now() };
    this.write(this.home.authFile, JSON.stringify(file));
  }

  async verify(password: string): Promise<boolean> {
    const file = this.read();
    return file !== null && (await verifyPassword(password, file.passwordHash));
  }

  passwordVersion(): string {
    const file = this.read();
    return file ? createHmac("sha256", this.secret()).update(file.passwordHash).digest("hex").slice(0, 16) : "";
  }

  secret(): Buffer {
    if (this.cachedSecret) return this.cachedSecret;
    if (this.env.COMMAND_SESSION_SECRET) {
      this.cachedSecret = Buffer.from(this.env.COMMAND_SESSION_SECRET, "utf8");
      return this.cachedSecret;
    }
    try {
      this.cachedSecret = Buffer.from(readFileSync(this.home.secretFile, "utf8"), "base64");
    } catch {
      this.cachedSecret = randomBytes(32);
      this.write(this.home.secretFile, this.cachedSecret.toString("base64"));
    }
    return this.cachedSecret;
  }

  ensureSetupToken(): string | null {
    if (this.isConfigured()) return null;
    try {
      return readFileSync(this.home.setupTokenFile, "utf8").trim();
    } catch {
      const token = randomBytes(18).toString("base64url");
      this.write(this.home.setupTokenFile, token);
      return token;
    }
  }

  verifySetupToken(given: string): boolean {
    const expected = this.ensureSetupToken();
    if (!expected) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  consumeSetupToken(): void {
    rmSync(this.home.setupTokenFile, { force: true });
  }

  private write(file: string, content: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      return;
    }
  }

  fileExists(): boolean {
    return existsSync(this.home.authFile);
  }
}

// --- Elevação (reautenticação para operações sensíveis, ex.: ler/apagar dados do Redis) ---

export const REDIS_COOKIE = "command_redis";
export const ELEVATION_TTL_MS = 5 * 60 * 1000;

export interface ElevationPayload {
  sub: "elevated";
  scope: string;
  iat: number;
  exp: number;
  pv: string;
}

export function signElevation(secret: Buffer, scope: string, passwordVersion: string, now: number, ttlMs = ELEVATION_TTL_MS): string {
  const payload: ElevationPayload = { sub: "elevated", scope, iat: now, exp: now + ttlMs, pv: passwordVersion };
  const body = b64(Buffer.from(JSON.stringify(payload)));
  const sig = b64(createHmac("sha256", secret).update(body).digest());
  return `${body}.${sig}`;
}

export function verifyElevation(secret: Buffer, token: string, scope: string, now: number, passwordVersion: string): ElevationPayload | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ElevationPayload;
    if (payload.sub !== "elevated" || payload.scope !== scope || typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (payload.pv !== passwordVersion) return null;
    return payload;
  } catch {
    return null;
  }
}

export function elevationCookie(value: string, secure: boolean, maxAgeSec = ELEVATION_TTL_MS / 1000): string {
  return `${REDIS_COOKIE}=${encodeURIComponent(value)}; Path=/api/redis; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

export function clearedElevationCookie(secure: boolean): string {
  return `${REDIS_COOKIE}=; Path=/api/redis; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}
