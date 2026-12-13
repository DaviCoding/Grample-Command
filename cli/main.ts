import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createEngine } from "../src/engine/bootstrap";
import { fullOrder } from "../src/engine/graph";
import { ManifestError } from "../src/engine/manifest/load";
import { PlanError } from "../src/engine/plan/planner";
import type { ActionKind, ActionRequest, Mode, Role } from "../src/engine/types";
import { backupCommand } from "./backup";
import { c, isBuildNoise, printFindings, printPlan, printStates } from "./render";

const USAGE = `Uso: grample <comando> [stacks...] [opções]

Comandos
  doctor                 diagnostica ambiente, Docker e restrições
  status                 estado de cada stack
  graph                  ordem de subida e dependências
  plan <ação> [stacks]   mostra plano e restrições sem executar
  up | deploy | down | restart | switch [stacks]
  jobs                   últimas execuções
  backup <sub>           status | run | list | prune | download [ref] | verify [ref] | daemon

Opções
  --mode dev|prod        padrão: o modo usual do perfil detectado
  --with-deps            inclui dependências duras (up/deploy/restart/switch)
  --with-dependents      inclui dependentes duros (down)
  --profile <nome>       profile opcional do compose (repetível), ex.: admin
  --volumes              down com remoção de volumes (bloqueado em stacks com dados)
  --yes                  não pede confirmação
  --json                 saída em JSON (doctor, status, plan)
  --verbose, -v          mostra todo o log do build (por padrão, o progresso do BuildKit é ocultado)
  --manifest <arquivo>   padrão: grample.manifest.json
  --config <arquivo>     padrão: command.config.json
  --root <pasta>         raiz das stacks
  --role dev|server      força o papel do ambiente
  --no-prune             backup run sem aplicar a retenção
  --dry-run              backup prune apenas simula
  --out <pasta>          backup download: pasta de destino
  --no-decrypt           backup download: mantém os arquivos criptografados
`;

const ACTIONS: Record<string, ActionKind> = {
  up: "up",
  deploy: "deploy",
  down: "down",
  restart: "restart",
  switch: "switch-mode",
};

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [s/N] `);
  rl.close();
  return /^(s|sim|y|yes)$/i.test(answer.trim());
}

let cleanup: () => Promise<void> = async () => {};
let interruptWaiter: (() => void) | null = null;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: "string" },
      "with-deps": { type: "boolean" },
      "with-dependents": { type: "boolean" },
      profile: { type: "string", multiple: true },
      volumes: { type: "boolean" },
      yes: { type: "boolean" },
      json: { type: "boolean" },
      manifest: { type: "string" },
      config: { type: "string" },
      root: { type: "string" },
      role: { type: "string" },
      verbose: { type: "boolean", short: "v" },
      "no-prune": { type: "boolean" },
      "dry-run": { type: "boolean" },
      "no-decrypt": { type: "boolean" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }
  if (values.mode && values.mode !== "dev" && values.mode !== "prod") {
    console.error("--mode deve ser dev ou prod");
    return 2;
  }
  if (values.role && values.role !== "dev" && values.role !== "server") {
    console.error("--role deve ser dev ou server");
    return 2;
  }

  const { engine } = await createEngine({
    manifestFile: values.manifest,
    configFile: values.config,
    root: values.root ? path.resolve(values.root) : undefined,
    role: values.role as Role | undefined,
  });
  cleanup = () => engine.supervisor.stopAll();
  const mode: Mode = (values.mode as Mode | undefined) ?? engine.profile.allowedModes[0] ?? "prod";

  if (command === "backup") {
    return backupCommand(engine, rest, {
      noPrune: values["no-prune"],
      dryRun: values["dry-run"],
      out: values.out,
      noDecrypt: values["no-decrypt"],
      json: values.json,
    });
  }

  if (command === "graph") {
    for (const id of fullOrder(engine.manifest.stacks)) {
      const s = engine.manifest.stacks.find((x) => x.id === id)!;
      const deps = s.dependsOn.map((d) => `${d.stack}${d.type === "soft" ? c.dim("~") : ""}`).join(", ");
      console.log(`${id.padEnd(10)} ${deps ? c.dim(`← ${deps}`) : c.dim("(sem dependências)")}`);
    }
    console.log(c.dim("\n~ = dependência mole"));
    return 0;
  }

  if (command === "jobs") {
    for (const j of engine.store.listJobs(15)) {
      console.log(`${new Date(j.startedAt).toLocaleString()}  ${j.status.padEnd(11)} ${j.action.padEnd(12)} ${j.targets.join(",")}  ${c.dim(j.id.slice(0, 8))}`);
    }
    return 0;
  }

  if (command === "doctor") {
    const d = await engine.doctor();
    if (values.json) {
      console.log(JSON.stringify(d, null, 2));
      return d.findings.some((f) => f.severity === "block") ? 1 : 0;
    }
    const p = d.profile;
    console.log(c.bold("Ambiente"));
    console.log(`  perfil   ${p.id} (papel ${p.role}, ${p.roleSource === "override" ? "definido" : "detectado"})`);
    console.log(`  sistema  ${p.host.os}/${p.host.arch}${p.host.wsl ? " (WSL)" : ""}, execução ${p.host.runtime === "container" ? "em container" : "no host"}`);
    console.log(`  docker   ${d.docker.cli ? (d.docker.daemon ? `engine ${d.docker.serverVersion}, compose ${d.docker.composeVersion ?? "?"}` : "CLI ok, daemon parado") : "não encontrado"}`);
    console.log(`  modos    permitidos: ${p.allowedModes.join(", ")}`);
    if (Object.keys(d.states).length) {
      console.log(c.bold("\nStacks"));
      printStates(d.states);
    }
    console.log(c.bold(`\nVerificações (up all, modo ${p.allowedModes[0]})`));
    printFindings(d.findings);
    return d.findings.some((f) => f.severity === "block") ? 1 : 0;
  }

  if (command === "status") {
    const states = await engine.status();
    if (values.json) console.log(JSON.stringify(states, null, 2));
    else printStates(states);
    return 0;
  }

  const isPlan = command === "plan";
  const actionName = isPlan ? rest[0] : command;
  const kind = actionName ? ACTIONS[actionName] : undefined;
  if (!kind) {
    console.error(`Comando desconhecido: ${command}\n`);
    console.log(USAGE);
    return 2;
  }
  const stackArgs = isPlan ? rest.slice(1) : rest;
  const request: ActionRequest = {
    kind,
    stacks: stackArgs.length ? stackArgs : "all",
    mode,
    withDeps: values["with-deps"],
    withDependents: values["with-dependents"],
    profiles: values.profile,
    removeVolumes: values.volumes,
  };

  const checked = await engine.check(request);
  if (values.json && isPlan) {
    console.log(JSON.stringify({ plan: checked.plan, findings: checked.findings, blocked: checked.blocked }, null, 2));
    return checked.blocked ? 2 : 0;
  }
  printFindings(checked.findings);
  console.log();
  printPlan(checked.plan);
  if (checked.blocked) {
    console.log(c.red("\nExecução bloqueada."));
    return 2;
  }
  if (isPlan) return 0;

  if (!values.yes && !(await confirm("\nExecutar?"))) {
    console.log(values.yes === undefined && !process.stdin.isTTY ? "Sem terminal interativo: use --yes." : "Cancelado.");
    return 2;
  }

  const onSignal = () => {
    if (interruptWaiter) interruptWaiter();
    else void cleanup().finally(() => process.exit(130));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const stackOfStep = new Map<string, string>();
  let currentStep = "";
  engine.bus.on((e) => {
    if (e.type === "step.started") {
      currentStep = e.step.id;
      stackOfStep.set(e.step.id, e.step.stack);
      console.log(c.cyan(`▶ ${e.step.label}`));
    } else if (e.type === "step.log") {
      if (!values.verbose && isBuildNoise(e.line)) return;
      const owner = stackOfStep.get(e.stepId);
      const prefix = e.stepId !== currentStep && owner ? `[${owner}] ` : "";
      console.log(c.dim(`    ${prefix}${e.line}`));
    } else if (e.type === "step.finished") {
      if (e.status === "ok") console.log(c.green("  ✔ ok"));
      else if (e.status === "failed") console.log(c.red(`  ✖ falhou: ${e.error}`));
    }
  });
  const result = await engine.run(request);
  console.log();
  if (result.status === "locked") {
    console.log(c.red("Outra operação está em andamento nessas stacks."));
    return 3;
  }
  if (result.status !== "ok") {
    console.log(c.red(`Falhou (job ${result.jobId.slice(0, 8)}).`));
    printStates(await engine.status());
    return 1;
  }
  console.log(c.green(`Concluído (job ${result.jobId.slice(0, 8)}).`));
  if (engine.supervisor.keys().length > 0) {
    console.log(c.yellow("Watch ativo. Ctrl+C encerra o watch (os containers continuam)."));
    await new Promise<void>((resolve) => {
      interruptWaiter = resolve;
    });
    interruptWaiter = null;
    await engine.supervisor.stopAll();
  }
  return 0;
}

main()
  .then(async (code) => {
    await cleanup();
    process.exit(code);
  })
  .catch(async (e: unknown) => {
    await cleanup();
    if (e instanceof ManifestError) console.error(e.message);
    else if (e instanceof PlanError) console.error(e.message);
    else console.error((e as Error).message);
    process.exit(2);
  });
