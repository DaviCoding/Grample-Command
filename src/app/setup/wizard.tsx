"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type { Candidate, SetupReport } from "@/server/setup";
import { api } from "../_lib/api";

type Role = "dev" | "server";

interface DiscoverResponse {
  root: string;
  candidates: Record<string, Candidate[]>;
}

const LAYOUT_LABEL: Record<string, string> = { v2: "layout novo", legacy: "layout antigo", none: "sem compose" };

function Badge({ tone, children }: { tone?: "ok" | "warn" | "bad"; children: React.ReactNode }) {
  return (
    <span className={`badge ${tone ?? ""}`}>
      <i />
      {children}
    </span>
  );
}

export function Wizard({ adminConfigured }: { adminConfigured: boolean }) {
  const router = useRouter();
  const labels = adminConfigured ? ["Ambiente", "Pastas", "Backup", "Concluir"] : ["Administrador", "Ambiente", "Pastas", "Backup", "Concluir"];
  const [index, setIndex] = useState(0);
  const [adminDone, setAdminDone] = useState(adminConfigured);
  const [report, setReport] = useState<SetupReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  const [role, setRole] = useState<Role>("dev");
  const [allowDevOnServer, setAllowDevOnServer] = useState(false);
  const [root, setRoot] = useState("");
  const [candidates, setCandidates] = useState<Record<string, Candidate[]>>({});
  const [dirs, setDirs] = useState<Record<string, string>>({});

  const current = labels[index]!;

  const loadReport = useCallback(async () => {
    const r = await api<SetupReport>("/api/setup/report");
    setReport(r);
    return r;
  }, []);

  useEffect(() => {
    if (!adminDone || report) return;
    void loadReport()
      .then((r) => {
        setRole(r.config.value?.role ?? r.profile.role);
        setAllowDevOnServer(r.config.value?.allowDevOnServer ?? false);
        setRoot(r.config.value?.root ?? "");
        setDirs(Object.fromEntries(r.stacks.map((s) => [s.id, s.dir])));
      })
      .catch((e: Error) => setError(e.message));
  }, [adminDone, report, loadReport]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const createAdmin = () =>
    run(async () => {
      if (password !== confirm) throw new Error("As senhas não conferem");
      await api("/api/setup/admin", { body: { token: token.trim(), password } });
      setAdminDone(true);
      setIndex(1);
    });

  const createNetwork = () =>
    run(async () => {
      await api("/api/setup/network", { method: "POST", body: {} });
      await loadReport();
    });

  const discover = () =>
    run(async () => {
      const res = await api<DiscoverResponse>("/api/setup/discover", { body: { root } });
      setRoot(res.root);
      setCandidates(res.candidates);
      setDirs((prev) => {
        const next = { ...prev };
        for (const [id, list] of Object.entries(res.candidates)) if (list[0]) next[id] = list[0].dir;
        return next;
      });
    });

  const finish = () =>
    run(async () => {
      const res = await api<{ engineReady: boolean; configError: string | null }>("/api/setup/config", { body: { root, role, dirs, allowDevOnServer } });
      if (!res.engineReady) throw new Error(res.configError ?? "O Command não conseguiu carregar a configuração");
      router.replace("/");
      router.refresh();
    });

  return (
    <div className="stack">
      <div className="wizard-steps">
        {labels.map((label, i) => (
          <span key={label} data-active={i === index} data-done={i < index}>
            {i < index ? "✓ " : ""}
            {label}
          </span>
        ))}
      </div>

      {error && <div className="notice bad">{error}</div>}

      {current === "Administrador" && (
        <div className="card stack">
          <p className="muted">
            Crie a senha do administrador. O token de setup foi impresso no log do servidor na primeira inicialização e também está no arquivo <code>data/setup-token</code>.
          </p>
          <div className="field">
            <label htmlFor="token">Token de setup</label>
            <input id="token" className="input input-mono" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
          </div>
          <div className="field">
            <label htmlFor="pw">Senha (mínimo 12 caracteres)</label>
            <input id="pw" className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          </div>
          <div className="field">
            <label htmlFor="pw2">Confirmar senha</label>
            <input id="pw2" className="input" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
          </div>
          <button className="btn btn-primary" disabled={busy || !token || password.length < 12} onClick={createAdmin}>
            Criar administrador
          </button>
        </div>
      )}

      {current === "Ambiente" && (
        <div className="card stack">
          {!report ? (
            <p className="muted">Verificando o ambiente…</p>
          ) : (
            <>
              <dl className="kv">
                <dt>Sistema</dt>
                <dd>
                  {report.host.os}/{report.host.arch}
                  {report.host.wsl ? " (WSL)" : ""}, {report.host.runtime === "container" ? "em container" : "no host"}
                </dd>
                <dt>Docker</dt>
                <dd>
                  {report.docker.daemon ? <Badge tone="ok">engine {report.docker.serverVersion}</Badge> : <Badge tone="bad">{report.docker.cli ? "daemon parado" : "não encontrado"}</Badge>}{" "}
                  {report.docker.composeVersion && <span className="muted small">compose {report.docker.composeVersion}</span>}
                </dd>
                <dt>Rede</dt>
                <dd className="row">
                  <code>{report.network.name}</code>
                  {report.network.exists ? (
                    <Badge tone="ok">existe</Badge>
                  ) : (
                    <>
                      <Badge tone="warn">não existe</Badge>
                      <button className="btn btn-sm" disabled={busy || !report.docker.daemon} onClick={createNetwork}>
                        Criar rede
                      </button>
                    </>
                  )}
                </dd>
              </dl>
              <div className="field">
                <label htmlFor="role">Papel deste ambiente</label>
                <select id="role" className="select" value={role} onChange={(e) => setRole(e.target.value as Role)}>
                  <option value="dev">Desenvolvimento (modo dev e prod)</option>
                  <option value="server">Servidor (somente produção)</option>
                </select>
                <span className="muted small">
                  Detectado: <b>{report.profile.role}</b> ({report.profile.roleSource === "override" ? "definido antes" : "automático"}). Linux fora do WSL é tratado como servidor por segurança.
                </span>
              </div>
              {role === "server" && (
                <label className="check">
                  <input type="checkbox" checked={allowDevOnServer} onChange={(e) => setAllowDevOnServer(e.target.checked)} />
                  Permitir modo dev no servidor (não recomendado)
                </label>
              )}
              {!report.docker.daemon && <div className="notice warn">Inicie o Docker antes de continuar. Você ainda pode salvar a configuração.</div>}
              <div className="row">
                <button className="btn btn-primary" onClick={() => setIndex(index + 1)}>
                  Continuar
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {current === "Pastas" && (
        <div className="card stack">
          <div className="field">
            <label htmlFor="root">Pasta que contém as stacks</label>
            <div className="row">
              <input id="root" className="input input-mono" style={{ flex: 1 }} placeholder="/apps ou C:/Users/voce/Projetos" value={root} onChange={(e) => setRoot(e.target.value)} />
              <button className="btn" disabled={busy || !root} onClick={discover}>
                Detectar
              </button>
            </div>
          </div>
          {report?.stacks.map((s) => {
            const options = candidates[s.id] ?? [];
            const chosen = options.find((c) => c.dir === dirs[s.id]);
            return (
              <div className="field" key={s.id}>
                <label htmlFor={`dir-${s.id}`}>{s.id}</label>
                <input id={`dir-${s.id}`} className="input input-mono" value={dirs[s.id] ?? ""} onChange={(e) => setDirs({ ...dirs, [s.id]: e.target.value })} list={`list-${s.id}`} />
                <datalist id={`list-${s.id}`}>
                  {options.map((c) => (
                    <option key={c.dir} value={c.dir} />
                  ))}
                </datalist>
                {chosen && (
                  <span className="small">
                    <Badge tone={chosen.layout === "v2" ? "ok" : "warn"}>{LAYOUT_LABEL[chosen.layout]}</Badge>
                    {chosen.layout === "legacy" && <span className="muted"> O Command gerencia apenas o layout novo (compose.base.yml). Migre esta stack antes de usar.</span>}
                  </span>
                )}
              </div>
            );
          })}
          <div className="row">
            <button className="btn" onClick={() => setIndex(index - 1)}>
              Voltar
            </button>
            <button className="btn btn-primary" disabled={!root} onClick={() => setIndex(index + 1)}>
              Continuar
            </button>
          </div>
        </div>
      )}

      {current === "Backup" && (
        <div className="card stack">
          <dl className="kv">
            <dt>Bucket</dt>
            <dd>
              <code>{report?.backup.bucket}</code>
            </dd>
            <dt>Credenciais R2</dt>
            <dd>{report?.backup.credentials ? <Badge tone="ok">configuradas</Badge> : <Badge tone="warn">ausentes</Badge>}</dd>
            <dt>Criptografia</dt>
            <dd>{report?.backup.encryption ? <Badge tone="ok">ligada</Badge> : <Badge>desligada</Badge>}</dd>
          </dl>
          {!report?.backup.credentials && (
            <div className="notice warn">
              Defina <code>BACKUP_R2_ACCOUNT_ID</code>, <code>BACKUP_R2_ACCESS_KEY_ID</code> e <code>BACKUP_R2_SECRET_ACCESS_KEY</code> no <code>.env</code> do Command e reinicie. Você pode concluir a configuração agora e ativar o backup depois.
            </div>
          )}
          <p className="muted small">Agenda, retenção (7 diários, 4 semanais, 12 mensais) e containers ficam no bloco <code>backup</code> do <code>command.config.json</code>.</p>
          <div className="row">
            <button className="btn" onClick={() => setIndex(index - 1)}>
              Voltar
            </button>
            <button className="btn btn-primary" onClick={() => setIndex(index + 1)}>
              Continuar
            </button>
          </div>
        </div>
      )}

      {current === "Concluir" && (
        <div className="card stack">
          <dl className="kv">
            <dt>Papel</dt>
            <dd>{role === "dev" ? "Desenvolvimento" : "Servidor"}</dd>
            <dt>Pasta raiz</dt>
            <dd>
              <code>{root}</code>
            </dd>
            {Object.entries(dirs).map(([id, dir]) => (
              <div key={id} style={{ display: "contents" }}>
                <dt>{id}</dt>
                <dd>
                  <code>{dir}</code>
                </dd>
              </div>
            ))}
          </dl>
          <div className="row">
            <button className="btn" onClick={() => setIndex(index - 1)}>
              Voltar
            </button>
            <button className="btn btn-primary" disabled={busy || !root} onClick={finish}>
              {busy ? "Salvando…" : "Salvar e abrir o painel"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
