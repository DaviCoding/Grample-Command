import { Supervisor, type ManagedProcess, type SpawnFn } from "../src/engine/run/supervisor";

/** Supervisor cujo `compose watch` "sobe os containers" chamando `onWatch` ao iniciar. */
export function watchingSupervisor(onWatch: (project: string) => void): Supervisor {
  const spawn: SpawnFn = (_cmd, args) => {
    const project = args[args.indexOf("-p") + 1] ?? "";
    if (args.includes("watch")) onWatch(project);
    const proc: ManagedProcess = { kill: () => undefined, onExit: () => undefined, onLine: () => undefined };
    return proc;
  };
  return new Supervisor(spawn);
}
