"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RedisKeyInfo, RedisKeyValue, RedisScanResult } from "@/engine/redis/redis";
import { ApiError, api } from "../_lib/api";

interface Session {
  enabled: boolean;
  container?: string;
  protectedPrefixes?: string[];
  maxDeleteKeys?: number;
  unlocked: boolean;
  expiresAt?: number | null;
}

type KeyDetail = RedisKeyValue & { protected: boolean };

function ttl(ms: number): string {
  if (ms === -1) return "sem expiração";
  if (ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} dias`;
}

function pretty(detail: KeyDetail): string {
  if (detail.type === "string") {
    const text = String(detail.value ?? "");
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return text;
    }
  }
  const items = detail.value as unknown[];
  if (detail.type === "hash" || detail.type === "zset") {
    const rows: string[] = [];
    for (let i = 0; i + 1 < items.length; i += 2) rows.push(`${String(items[i])}  ${detail.type === "zset" ? "→ score " : "= "}${String(items[i + 1])}`);
    return rows.join("\n");
  }
  return JSON.stringify(items, null, 2);
}

export function RedisPanel() {
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [pattern, setPattern] = useState("*");
  const [keys, setKeys] = useState<RedisKeyInfo[]>([]);
  const [cursor, setCursor] = useState("0");
  const [dbSize, setDbSize] = useState<number | null>(null);
  const [searched, setSearched] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<KeyDetail | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const lockTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lockedLocally = useCallback(() => {
    setSession((s) => (s ? { ...s, unlocked: false, expiresAt: null } : s));
    setKeys([]);
    setDetail(null);
    setSelected(new Set());
    setSearched(false);
    setConfirming(false);
  }, []);

  const handle = useCallback(
    (e: unknown) => {
      if (e instanceof ApiError && e.status === 401 && e.data.code === "unauthenticated") window.location.assign("/login");
      else if (e instanceof ApiError && e.data.code === "redis_locked") {
        lockedLocally();
        setError("O acesso expirou. Informe a senha novamente.");
      } else setError((e as Error).message);
    },
    [lockedLocally],
  );

  useEffect(() => {
    api<Session>("/api/redis/session").then(setSession, handle);
  }, [handle]);

  // Bloqueia sozinho quando o desbloqueio vence.
  useEffect(() => {
    if (lockTimer.current) clearTimeout(lockTimer.current);
    if (session?.unlocked && session.expiresAt) {
      lockTimer.current = setTimeout(lockedLocally, Math.max(0, session.expiresAt - Date.now()));
    }
    return () => {
      if (lockTimer.current) clearTimeout(lockTimer.current);
    };
  }, [session, lockedLocally]);

  async function unlock(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/api/redis/unlock", { body: { password } });
      setPassword("");
      setSession(await api<Session>("/api/redis/session"));
    } catch (e) {
      handle(e);
    } finally {
      setBusy(false);
    }
  }

  async function lock() {
    await api("/api/redis/lock", { method: "POST", body: {} }).catch(() => undefined);
    lockedLocally();
  }

  async function search(more = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api<RedisScanResult>(`/api/redis/keys?pattern=${encodeURIComponent(pattern || "*")}&cursor=${more ? cursor : "0"}&limit=100`);
      setKeys((prev) => (more ? [...prev, ...res.keys] : res.keys));
      setCursor(res.cursor);
      setDbSize(res.dbSize);
      setSearched(true);
      if (!more) setSelected(new Set());
    } catch (e) {
      handle(e);
    } finally {
      setBusy(false);
    }
  }

  async function open(key: string) {
    setError(null);
    try {
      setDetail(await api<KeyDetail>(`/api/redis/key?name=${encodeURIComponent(key)}`));
    } catch (e) {
      setDetail(null);
      handle(e);
    }
  }

  async function remove(ev: React.FormEvent) {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ requested: number; deleted: number }>("/api/redis/delete", { body: { keys: [...selected], password: confirmPassword } });
      setNotice(`${res.deleted} de ${res.requested} chave(s) apagada(s).`);
      setConfirming(false);
      setConfirmPassword("");
      setDetail(null);
      setKeys((prev) => prev.filter((k) => !selected.has(k.key)));
      setSelected(new Set());
    } catch (e) {
      handle(e);
      setConfirmPassword("");
    } finally {
      setBusy(false);
    }
  }

  if (!session) return error ? <div className="notice bad">{error}</div> : null;
  if (!session.enabled) return null;

  const prefixes = session.protectedPrefixes ?? [];
  const isProtected = (k: string) => prefixes.some((p) => k.startsWith(p));
  const max = session.maxDeleteKeys ?? 200;
  const toggle = (k: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else if (next.size < max) next.add(k);
      return next;
    });

  return (
    <div className="card stack">
      <div className="row">
        <h2>Redis</h2>
        <span className="badge mono">{session.container}</span>
        <span className={`badge ${session.unlocked ? "warn" : ""}`}>
          <i />
          {session.unlocked ? "desbloqueado" : "bloqueado"}
        </span>
        <div className="spacer" />
        {session.unlocked && (
          <button className="btn btn-sm" onClick={() => void lock()}>
            Bloquear
          </button>
        )}
      </div>
      {error && <div className="notice bad">{error}</div>}
      {notice && <div className="notice ok">{notice}</div>}

      {!session.unlocked ? (
        <form className="stack" onSubmit={unlock} style={{ maxWidth: 420 }}>
          <p className="muted small" style={{ margin: 0 }}>
            Os valores no Redis podem conter dados sensíveis (sessões, tokens). Digite a senha do administrador para liberar a leitura por 5 minutos. Apagar pede a senha outra vez.
          </p>
          <input className="input" type="password" autoComplete="current-password" placeholder="Senha do administrador" value={password} onChange={(e) => setPassword(e.target.value)} />
          <div>
            <button className="btn btn-primary" disabled={busy || password.length === 0}>
              Desbloquear
            </button>
          </div>
        </form>
      ) : (
        <>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <input className="input input-mono" style={{ flex: 1, minWidth: 220 }} value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="Padrão, ex.: session:* (use * para tudo)" aria-label="Padrão de chaves" />
            <button className="btn btn-primary" disabled={busy}>
              {busy ? "Buscando…" : "Buscar"}
            </button>
          </form>
          {prefixes.length > 0 && <div className="muted small">Protegidas contra exclusão: {prefixes.map((p) => `${p}*`).join(", ")}</div>}

          {searched && (
            <div className="redis-grid">
              <div className="stack" style={{ gap: 8 }}>
                <div className="row small muted">
                  <span>
                    {keys.length} chave(s) listada(s){dbSize !== null && ` · ${dbSize} no banco`}
                  </span>
                  <div className="spacer" />
                  <button className="btn btn-sm btn-danger" disabled={selected.size === 0 || busy} onClick={() => setConfirming(true)}>
                    Apagar selecionadas ({selected.size})
                  </button>
                </div>
                <div className="table-wrap" style={{ maxHeight: 360 }}>
                  <table className="table small">
                    <tbody>
                      {keys.map((k) => (
                        <tr key={k.key} className={detail?.key === k.key ? "active" : ""}>
                          <td style={{ width: 28 }}>
                            <input type="checkbox" aria-label={`Selecionar ${k.key}`} checked={selected.has(k.key)} disabled={isProtected(k.key)} onChange={() => toggle(k.key)} title={isProtected(k.key) ? "Chave protegida" : undefined} />
                          </td>
                          <td>
                            <button className="link mono" onClick={() => void open(k.key)}>
                              {k.key}
                            </button>
                          </td>
                          <td className="muted">{k.type}</td>
                          <td className="muted">{ttl(k.ttlMs)}</td>
                        </tr>
                      ))}
                      {keys.length === 0 && (
                        <tr>
                          <td className="muted">Nenhuma chave encontrada.</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {cursor !== "0" && (
                  <div>
                    <button className="btn btn-sm" disabled={busy} onClick={() => void search(true)}>
                      Carregar mais
                    </button>
                  </div>
                )}
              </div>
              <div className="stack" style={{ gap: 8 }}>
                {detail ? (
                  <>
                    <div className="row small">
                      <b className="mono" style={{ wordBreak: "break-all" }}>{detail.key}</b>
                    </div>
                    <div className="muted small">
                      {detail.type} · {detail.size} {detail.type === "string" ? "byte(s)" : "item(ns)"} · expira: {ttl(detail.ttlMs)}
                      {detail.protected && " · protegida"}
                    </div>
                    <pre className="log" style={{ maxHeight: 300 }}>{pretty(detail)}</pre>
                    {detail.truncated && <div className="muted small">Exibindo só o começo do conteúdo.</div>}
                  </>
                ) : (
                  <p className="muted small">Clique em uma chave para ver o valor.</p>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {confirming && (
        <div className="overlay" role="dialog" aria-modal="true">
          <form className="modal stack" onSubmit={remove}>
            <h2>Apagar {selected.size} chave(s) do Redis</h2>
            <p className="muted small" style={{ margin: 0 }}>Não há como desfazer, a não ser restaurando um backup.</p>
            <pre className="log" style={{ maxHeight: 160 }}>{[...selected].slice(0, 15).join("\n")}{selected.size > 15 ? `\n… e mais ${selected.size - 15}` : ""}</pre>
            <input className="input" type="password" autoFocus autoComplete="current-password" placeholder="Senha do administrador" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} />
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => { setConfirming(false); setConfirmPassword(""); }}>
                Cancelar
              </button>
              <button className="btn btn-danger" disabled={busy || confirmPassword.length === 0}>
                Apagar
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
