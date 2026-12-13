import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  AuthStore,
  RateLimiter,
  SESSION_COOKIE,
  clearedCookie,
  hashPassword,
  isSecureRequest,
  parseCookies,
  sameOrigin,
  sessionCookie,
  signSession,
  verifyPassword,
  verifySession,
} from "../src/server/auth";
import { resolveHome } from "../src/server/home";

const root = mkdtempSync(path.join(tmpdir(), "gcmd-auth-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });
const homeIn = (name: string) => resolveHome({ COMMAND_HOME: path.join(root, name) });

describe("senhas", () => {
  it("verifica a senha correta e rejeita a errada", async () => {
    const stored = await hashPassword("uma senha bem longa");
    expect(stored.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(await verifyPassword("uma senha bem longa", stored)).toBe(true);
    expect(await verifyPassword("outra senha qualquer", stored)).toBe(false);
  });

  it("usa um sal diferente a cada hash e rejeita formatos inválidos", async () => {
    expect(await hashPassword("mesma senha 123")).not.toBe(await hashPassword("mesma senha 123"));
    expect(await verifyPassword("x", "lixo")).toBe(false);
    expect(await verifyPassword("x", "bcrypt$1$2$3$4$5")).toBe(false);
  });
});

describe("sessão", () => {
  const secret = Buffer.from("s".repeat(32));
  const now = 1_000_000;

  it("assina e verifica", () => {
    const token = signSession(secret, "pv1", now, 60_000);
    expect(verifySession(secret, token, now + 1000, "pv1")).toMatchObject({ sub: "admin", iat: now, exp: now + 60_000, pv: "pv1" });
  });

  it("rejeita expirada, adulterada, segredo errado e versão de senha diferente", () => {
    const token = signSession(secret, "pv1", now, 60_000);
    expect(verifySession(secret, token, now + 60_000, "pv1")).toBeNull();
    const [body, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "admin", iat: now, exp: now + 9e9, pv: "pv1" })).toString("base64url");
    expect(verifySession(secret, `${forged}.${sig}`, now, "pv1")).toBeNull();
    expect(verifySession(secret, `${body}.x`, now, "pv1")).toBeNull();
    expect(verifySession(Buffer.from("o".repeat(32)), token, now, "pv1")).toBeNull();
    expect(verifySession(secret, token, now, "pv2")).toBeNull();
    expect(verifySession(secret, "semponto", now)).toBeNull();
  });

  it("monta cookies seguros", () => {
    const c = sessionCookie("a b", true, 100);
    expect(c).toContain(`${SESSION_COOKIE}=a%20b`);
    for (const attr of ["HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=100", "Secure"]) expect(c).toContain(attr);
    expect(sessionCookie("x", false)).not.toContain("Secure");
    expect(clearedCookie(false)).toContain("Max-Age=0");
    expect(parseCookies(`a=1; ${SESSION_COOKIE}=a%20b; lixo`)).toEqual({ a: "1", [SESSION_COOKIE]: "a b" });
    expect(parseCookies(null)).toEqual({});
  });
});

describe("origem e HTTPS", () => {
  it("aceita só a mesma origem em requisições que alteram estado", () => {
    expect(sameOrigin(req("http://x/api", { host: "cmd.local:4000", origin: "http://cmd.local:4000" }))).toBe(true);
    expect(sameOrigin(req("http://x/api", { host: "cmd.local:4000", origin: "http://evil.com" }))).toBe(false);
    expect(sameOrigin(req("http://x/api", { host: "cmd.local", origin: "not a url" }))).toBe(false);
    expect(sameOrigin(req("http://x/api", { "x-forwarded-host": "cmd.grample.app", host: "internal:4000", origin: "https://cmd.grample.app" }))).toBe(true);
  });

  it("sem Origin, usa Sec-Fetch-Site", () => {
    expect(sameOrigin(req("http://x/api", { host: "h", "sec-fetch-site": "same-origin" }))).toBe(true);
    expect(sameOrigin(req("http://x/api", { host: "h", "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(sameOrigin(req("http://x/api", { host: "h" }))).toBe(false);
  });

  it("detecta HTTPS por variável, cabeçalho do proxy ou URL", () => {
    expect(isSecureRequest(req("http://x/"), { COMMAND_COOKIE_SECURE: "1" })).toBe(true);
    expect(isSecureRequest(req("http://x/", { "x-forwarded-proto": "https" }), {})).toBe(true);
    expect(isSecureRequest(req("http://x/", { "x-forwarded-proto": "http" }), {})).toBe(false);
    expect(isSecureRequest(req("https://x/"), {})).toBe(true);
    expect(isSecureRequest(req("http://x/"), {})).toBe(false);
  });
});

describe("limite de tentativas", () => {
  it("bloqueia após o máximo, libera depois da janela e permite reset", () => {
    let now = 0;
    const l = new RateLimiter(3, 60_000, () => now);
    expect(l.check("ip").allowed).toBe(true);
    l.fail("ip");
    l.fail("ip");
    l.fail("ip");
    const blocked = l.check("ip");
    expect(blocked).toEqual({ allowed: false, retryAfterSec: 60 });
    expect(l.check("outro").allowed).toBe(true);
    now = 59_000;
    expect(l.check("ip").retryAfterSec).toBe(1);
    now = 60_001;
    expect(l.check("ip").allowed).toBe(true);
    l.fail("ip");
    l.fail("ip");
    l.fail("ip");
    l.reset("ip");
    expect(l.check("ip").allowed).toBe(true);
  });
});

describe("AuthStore", () => {
  it("começa sem administrador e com token de setup estável", () => {
    const store = new AuthStore(homeIn("a"), {});
    expect(store.isConfigured()).toBe(false);
    const token = store.ensureSetupToken()!;
    expect(token.length).toBeGreaterThanOrEqual(20);
    expect(new AuthStore(homeIn("a"), {}).ensureSetupToken()).toBe(token);
    expect(store.verifySetupToken(token)).toBe(true);
    expect(store.verifySetupToken("errado")).toBe(false);
    expect(store.verifySetupToken(`${token}x`)).toBe(false);
  });

  it("exige senha forte, grava hash e apaga o token ao concluir", async () => {
    const store = new AuthStore(homeIn("b"), {});
    store.ensureSetupToken();
    await expect(store.setPassword("curta")).rejects.toThrow(/pelo menos 12/);
    await store.setPassword("uma senha forte 123");
    store.consumeSetupToken();
    expect(store.isConfigured()).toBe(true);
    expect(store.ensureSetupToken()).toBeNull();
    expect(store.verifySetupToken("qualquer")).toBe(false);
    expect(await store.verify("uma senha forte 123")).toBe(true);
    expect(await store.verify("outra senha forte")).toBe(false);
    expect(await new AuthStore(homeIn("none"), {}).verify("x")).toBe(false);
  });

  it("persiste o segredo da sessão com permissão restrita e invalida sessões ao trocar a senha", async () => {
    const home = homeIn("c");
    const store = new AuthStore(home, {});
    await store.setPassword("primeira senha forte");
    const secret = store.secret();
    expect(new AuthStore(home, {}).secret().equals(secret)).toBe(true);
    if (process.platform !== "win32") expect(statSync(home.secretFile).mode & 0o777).toBe(0o600);
    const v1 = store.passwordVersion();
    await store.setPassword("segunda senha forte");
    expect(store.passwordVersion()).not.toBe(v1);
    expect(new AuthStore(homeIn("d"), { COMMAND_SESSION_SECRET: "fixo-do-ambiente" }).secret().toString()).toBe("fixo-do-ambiente");
  });

  it("ignora arquivo de autenticação corrompido", () => {
    const home = homeIn("e");
    new AuthStore(home, {}).ensureSetupToken();
    writeFileSync(home.authFile, "{lixo");
    expect(new AuthStore(home, {}).isConfigured()).toBe(false);
  });
});
