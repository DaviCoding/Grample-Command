// Grample Command — comportamento da página única.
// Abas, terminal persistente, ações (Git/Docker/.env) e atualização sem recarregar.
(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const csrf = () => ($('meta[name="csrf-token"]') || {}).content || "";
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
  const byId = (attr, id) => $(`[${attr}="${CSS.escape(String(id))}"]`);

  // ---------- Abas ----------
  let currentTab = "projects";

  const selectTab = (name) => {
    const names = $$("[data-tab]").map((tab) => tab.dataset.tab);
    currentTab = names.includes(name) ? name : names[0];
    $$("[data-tab]").forEach((tab) => {
      const active = tab.dataset.tab === currentTab;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    $$("[data-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== currentTab;
    });
  };

  // ---------- Terminal ----------
  const log = $("#deploy-log");
  const status = $("#log-status");
  const panel = $("#terminal-panel");
  const toggle = $('[data-action="toggle-terminal"]');
  const EMPTY = log ? log.textContent : "";
  const MAX_LOG = 200000;

  const time = () => new Date().toLocaleTimeString("pt-BR");
  const setStatus = (text) => { if (status) status.textContent = text; };

  const print = (text) => {
    if (!log) return;
    if (log.textContent === EMPTY) log.textContent = "";
    log.textContent = (log.textContent + text + "\n").slice(-MAX_LOG);
    log.scrollTop = log.scrollHeight;
  };
  const printLogs = (logs) => (logs || []).forEach((line) => line && print(line));

  const setCollapsed = (collapsed) => {
    if (!panel || !toggle) return;
    panel.classList.toggle("terminal-collapsed", collapsed);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.textContent = collapsed ? "Mostrar" : "Ocultar";
  };
  const openTerminal = () => setCollapsed(false);

  // Mantém o conteúdo do terminal se a página for recarregada.
  const KEY = "command:terminal";
  const restoreTerminal = () => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
      if (saved && saved.log) {
        log.textContent = saved.log;
        setStatus(saved.status || "");
        log.scrollTop = log.scrollHeight;
      }
    } catch {}
  };
  let saveTimer;
  const saveTerminal = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        if (log.textContent === EMPTY) return;
        sessionStorage.setItem(KEY, JSON.stringify({ log: log.textContent, status: status ? status.textContent : "" }));
      } catch {}
    }, 300);
  };

  // ---------- HTTP ----------
  async function api(method, url, body) {
    const headers = { accept: "application/json", "x-csrf-token": csrf() };
    const options = { method, headers, credentials: "same-origin" };
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      options.body = JSON.stringify(body || {});
    }

    const response = await fetch(url, options);
    const data = await response.json().catch(() => ({}));

    if (response.status === 401) {
      location.href = "/sign-in";
      throw new Error("Sessão expirada.");
    }
    if (!response.ok) throw new Error(data.message || `Erro ${response.status}`);
    return data;
  }

  // ---------- Senha de confirmação ----------
  function askPassword(label) {
    const dialog = $("#confirm-dialog");
    const form = $("#confirm-form");
    const input = $("#confirm-password");
    $("#confirm-text").textContent = label;
    input.value = "";

    return new Promise((resolve) => {
      let value = null;
      const finish = () => {
        form.removeEventListener("submit", onSubmit);
        dialog.removeEventListener("close", finish);
        input.value = "";
        resolve(value);
      };
      const onSubmit = (event) => {
        event.preventDefault();
        value = input.value;
        dialog.close();
      };
      form.addEventListener("submit", onSubmit);
      dialog.addEventListener("close", finish);
      $("[data-confirm-cancel]").onclick = () => dialog.close();
      dialog.showModal();
      input.focus();
    });
  }

  // ---------- Atualização de partes da página ----------
  function renderContainers(rt) {
    const list = rt.containers || [];
    if (!list.length) return '<span class="empty-runtime">Nenhum container encontrado.</span>';
    return list.map((c) => `
      <div class="runtime-container">
        <strong>${esc(c.service)}</strong>
        <span class="muted">${esc(c.name)}</span>
        <span class="status ${esc(String(c.state).toLowerCase())}">${esc(c.health || c.state)}</span>
      </div>`).join("");
  }

  function updateRuntime(projectId, rt) {
    if (!rt) return;
    const state = byId("data-runtime-state", projectId);
    if (state) {
      state.textContent = rt.state;
      state.className = `status ${rt.state}`;
    }
    const count = byId("data-runtime-count", projectId);
    if (count) count.textContent = (rt.containers || []).length;
    const containers = byId("data-runtime-containers", projectId);
    if (containers) containers.innerHTML = renderContainers(rt);
  }

  // Busca a página de novo e troca só abas/painéis; terminal e modais ficam intactos.
  async function refresh() {
    try {
      const response = await fetch("/", { credentials: "same-origin", headers: { accept: "text/html" } });
      if (response.redirected && response.url.includes("/sign-in")) {
        location.href = "/sign-in";
        return;
      }
      if (!response.ok) return;
      const doc = new DOMParser().parseFromString(await response.text(), "text/html");
      [".topbar .tabs", ".container"].forEach((selector) => {
        const fresh = $(selector, doc);
        const current = $(selector);
        if (fresh && current) current.replaceWith(fresh);
      });
      selectTab(currentTab);
    } catch {}
  }

  // ---------- Execução de ações ----------
  let running = false;

  async function execute({ button, label, password = false, task, reload = false }) {
    if (running) {
      openTerminal();
      print(`[${time()}] Aguarde: ainda há uma ação em andamento.`);
      return;
    }

    let pwd;
    if (password) {
      pwd = await askPassword(`Confirme para: ${label}`);
      if (pwd === null) return;
    }

    running = true;
    const card = button ? button.closest(".project") : null;
    const disabled = card ? $$("button", card).filter((b) => b.disabled) : [];
    if (card) {
      card.classList.add("busy");
      $$("button", card).forEach((b) => { b.disabled = true; });
    }

    openTerminal();
    setStatus("Executando…");
    print(`\n[${time()}] ▶ ${label}`);

    let ok = false;
    try {
      await task(pwd);
      setStatus("Concluído");
      print(`[${time()}] ✓ ${label}`);
      ok = true;
    } catch (error) {
      setStatus("Falhou");
      print(`[${time()}] ✗ ${error.message}`);
    } finally {
      running = false;
      if (card && card.isConnected) {
        card.classList.remove("busy");
        $$("button", card).forEach((b) => { b.disabled = disabled.includes(b); });
      }
    }

    if (ok && reload) await refresh();
  }

  const projectName = (button) => {
    const card = button.closest(".project");
    const title = card && $(".project-title strong", card);
    return title ? title.textContent.trim() : button.dataset.projectId;
  };

  const runtimeActions = {
    "runtime-start": ["start", "Start"],
    "runtime-stop": ["stop", "Stop"],
    "runtime-restart": ["restart", "Restart"],
    "runtime-rebuild": ["rebuild", "Rebuild"],
    "runtime-down": ["down", "Down"],
  };

  // ---------- Modal do .env ----------
  const envModal = $("[data-env-modal]");
  const envEditor = $("#env-editor");
  let envProject = null;

  const openEnv = (button) => {
    envProject = { id: button.dataset.projectId, name: button.dataset.projectName || button.dataset.projectId };
    $("#env-modal-title").textContent = `Criar .env · ${envProject.name}`;
    envEditor.value = "";
    envModal.classList.remove("hidden");
    envModal.setAttribute("aria-hidden", "false");
    envEditor.focus();
  };
  const closeEnv = () => {
    envModal.classList.add("hidden");
    envModal.setAttribute("aria-hidden", "true");
    envProject = null;
  };

  // ---------- Cliques ----------
  document.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-tab]");
    if (tab) {
      history.replaceState(null, "", `#${tab.dataset.tab}`);
      selectTab(tab.dataset.tab);
      return;
    }

    const button = event.target.closest("[data-action]");
    if (!button || button.disabled) return;

    const action = button.dataset.action;
    const id = button.dataset.projectId;

    if (action === "toggle-terminal") return setCollapsed(!panel.classList.contains("terminal-collapsed"));
    if (action === "open-env-editor") return openEnv(button);
    if (action === "close-env-editor") return closeEnv();

    if (action === "check") {
      return execute({
        button,
        label: `Verificar pull · ${projectName(button)}`,
        task: async () => {
          const result = await api("POST", `/deployments/${id}/check`, {});
          printLogs(result.logs);
          const current = byId("data-current", id);
          const remote = byId("data-remote", id);
          if (current) current.textContent = result.currentShort;
          if (remote) remote.textContent = result.remoteShort;
          const deploy = $(`[data-action="deploy"][data-project-id="${CSS.escape(id)}"]`);
          if (deploy) deploy.disabled = !result.updateAvailable;
          print(result.updateAvailable
            ? `${result.behind} commit(s) atrás — atualização disponível.`
            : "Já está atualizado.");
        },
      });
    }

    if (action === "deploy") {
      return execute({
        button, password: true, reload: true,
        label: `Atualizar · ${projectName(button)}`,
        task: async (password) => {
          const result = await api("POST", `/deployments/${id}/deploy`, { password });
          printLogs(result.logs);
          if (result.status === "failed") throw new Error("Deploy falhou.");
        },
      });
    }

    if (action === "initialize") {
      return execute({
        button, password: true, reload: true,
        label: `Criar projeto · ${projectName(button)}`,
        task: async (password) => printLogs((await api("POST", `/projects/${id}/initialize`, { password })).logs),
      });
    }

    if (action === "bootstrap-grample") {
      return execute({
        button, password: true, reload: true,
        label: "Inicializar Grample",
        task: async (password) => printLogs((await api("POST", "/projects/bootstrap-grample", { password })).logs),
      });
    }

    if (action === "runtime-status") {
      return execute({
        button,
        label: `Status · ${projectName(button)}`,
        task: async () => {
          const result = await api("GET", `/execution/${id}/status`);
          printLogs(result.logs);
          updateRuntime(id, result);
          print(`Estado: ${result.state}`);
        },
      });
    }

    if (action === "runtime-logs") {
      return execute({
        button,
        label: `Logs · ${projectName(button)}`,
        task: async () => printLogs((await api("GET", `/execution/${id}/logs?tail=200`)).logs),
      });
    }

    if (runtimeActions[action]) {
      const [path, name] = runtimeActions[action];
      return execute({
        button, password: true,
        label: `${name} · ${projectName(button)}`,
        task: async (password) => {
          const result = await api("POST", `/execution/${id}/${path}`, { password });
          printLogs(result.logs);
          updateRuntime(id, result.runtime);
        },
      });
    }

    if (action === "adopt-env") {
      return execute({
        button, password: true, reload: true,
        label: `Adotar .env · ${projectName(button)}`,
        task: async (password) => {
          const result = await api("POST", `/projects/${id}/env/adopt`, { password });
          print(result.message || result.status);
        },
      });
    }

    if (action === "create-env") {
      if (!envProject) return;
      const content = envEditor.value;
      if (!content.trim()) {
        envEditor.focus();
        return;
      }
      const project = envProject;
      return execute({
        button, password: true, reload: true,
        label: `Criar .env · ${project.name}`,
        task: async (password) => {
          const result = await api("POST", `/projects/${project.id}/env`, { password, content });
          closeEnv();
          print(result.message || result.status);
        },
      });
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && envModal && !envModal.classList.contains("hidden") && !$("#confirm-dialog").open) closeEnv();
  });
  window.addEventListener("hashchange", () => selectTab(location.hash.slice(1)));

  // ---------- Início ----------
  selectTab(location.hash.slice(1));
  if (log) {
    restoreTerminal();
    const options = { childList: true, characterData: true, subtree: true };
    new MutationObserver(saveTerminal).observe(log, options);
    if (status) new MutationObserver(saveTerminal).observe(status, options);
  }
  // No celular o terminal começa recolhido para não ocupar a tela.
  if (window.matchMedia("(max-width: 720px)").matches) setCollapsed(true);
})();
