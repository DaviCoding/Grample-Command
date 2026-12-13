import { describe, expect, it } from "vitest";
import { createProcessTools, descendantsOf, findWatchers, isAlive, isOrphan, parsePowerShell, parsePs } from "../src/engine/host/processes";
import type { Exec, RunResult } from "../src/engine/host/shell";

const res = (over: Partial<RunResult> = {}): RunResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...over });
const WIN = '"C:\\Program Files\\Docker\\cli-plugins\\docker-compose.exe" compose -p grample-backend -f compose.base.yml -f compose.dev.yml watch';

describe("processos", () => {
  it("lê a saída do ps", () => {
    const out = "    1     0 /sbin/init\n 4242  1200 docker compose -p grample-backend -f a.yml watch\nlixo\n";
    expect(parsePs(out)).toEqual([
      { pid: 1, ppid: 0, cmd: "/sbin/init" },
      { pid: 4242, ppid: 1200, cmd: "docker compose -p grample-backend -f a.yml watch" },
    ]);
  });

  it("lê a saída do PowerShell, inclusive vírgulas na linha de comando", () => {
    const out = `25100,999,${WIN}\r\n300,4,C:\\x\\a.exe --lista=a,b,c\r\n,,\r\n`;
    expect(parsePowerShell(out)).toEqual([
      { pid: 25100, ppid: 999, cmd: WIN },
      { pid: 300, ppid: 4, cmd: "C:\\x\\a.exe --lista=a,b,c" },
    ]);
  });

  it("encontra só o watch do projeto pedido", () => {
    const procs = [
      { pid: 1, ppid: 0, cmd: WIN },
      { pid: 2, ppid: 0, cmd: "docker compose -p grample-backend2 -f a.yml watch" },
      { pid: 3, ppid: 0, cmd: "docker compose -p grample-gl -f a.yml watch" },
      { pid: 4, ppid: 0, cmd: "docker compose -p grample-backend -f a.yml up -d" },
      { pid: 5, ppid: 0, cmd: "node server.js -p grample-backend watch" },
      { pid: 6, ppid: 0, cmd: "docker compose --project-name grample-backend watch" },
    ];
    expect(findWatchers(procs, "grample-backend").map((p) => p.pid)).toEqual([1]);
    expect(findWatchers(procs, "grample-gl").map((p) => p.pid)).toEqual([3]);
    expect(findWatchers(procs, "a.b")).toEqual([]);
  });

  it("só considera processos cujo executável é o Docker", () => {
    const procs = [
      { pid: 1, ppid: 0, cmd: '"C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe" compose -p grample-backend -f a.yml watch' },
      { pid: 2, ppid: 0, cmd: "C:\\Program Files\\Docker\\cli-plugins\\docker-compose.exe compose -p grample-backend -f a.yml watch" },
      { pid: 3, ppid: 0, cmd: "/usr/libexec/docker/cli-plugins/docker-compose compose -p grample-backend watch" },
      { pid: 4, ppid: 0, cmd: "/bin/sh -c eval \"$fn\"; docker compose -p grample-backend -f a.yml watch" },
      { pid: 5, ppid: 0, cmd: 'cmd.exe /c "docker compose -p grample-backend watch"' },
      { pid: 6, ppid: 0, cmd: "node /home/u/projetos/docker-notes.js compose -p grample-backend watch" },
      { pid: 7, ppid: 0, cmd: "vim docker compose -p grample-backend watch" },
      { pid: 8, ppid: 0, cmd: '"C:\\Program Files\\Docker\\Docker\\resources\\com.docker.cli.exe" compose -p grample-backend watch' },
      { pid: 9, ppid: 0, cmd: "/usr/bin/docker -p grample-backend watch" },
    ];
    expect(findWatchers(procs, "grample-backend").map((p) => p.pid)).toEqual([1, 2, 3, 8]);
  });

  it("lista processos no Windows via PowerShell codificado e no POSIX via ps", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const run: Exec = async (cmd, args) => {
      calls.push({ cmd, args });
      return res({ stdout: cmd === "ps" ? " 7 1 docker compose -p x watch\n" : "8,1,docker compose -p x watch\n" });
    };
    const win = await createProcessTools(run, "win32").list();
    expect(calls[0]!.cmd).toBe("powershell.exe");
    expect(calls[0]!.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(Buffer.from(calls[0]!.args[3]!, "base64").toString("utf16le")).toContain("Win32_Process");
    expect(win[0]).toMatchObject({ pid: 8, ppid: 1 });
    const posix = await createProcessTools(run, "linux").list();
    expect(calls[1]).toEqual({ cmd: "ps", args: ["-eo", "pid=,ppid=,args="] });
    expect(posix[0]).toMatchObject({ pid: 7 });
  });

  it("falha da listagem vira lista vazia", async () => {
    const run: Exec = async () => res({ code: 1 });
    expect(await createProcessTools(run, "linux").list()).toEqual([]);
    expect(await createProcessTools(run, "win32").list()).toEqual([]);
  });

  it("no Windows encerra a árvore inteira com taskkill", async () => {
    const calls: string[][] = [];
    const run: Exec = async (_c, args) => (calls.push(args), res());
    await createProcessTools(run, "win32").kill(25100);
    expect(calls).toEqual([["/PID", "25100", "/T", "/F"]]);
  });

  it("calcula descendentes e órfãos", () => {
    const procs = [
      { pid: 10, ppid: 1, cmd: "a" },
      { pid: 11, ppid: 10, cmd: "b" },
      { pid: 12, ppid: 11, cmd: "c" },
      { pid: 20, ppid: 1, cmd: "d" },
    ];
    expect([...descendantsOf(procs, 10)].sort()).toEqual([11, 12]);
    expect(descendantsOf(procs, 99).size).toBe(0);
    expect(isOrphan({ pid: 1, ppid: 1, cmd: "" }, () => true)).toBe(true);
    expect(isOrphan({ pid: 1, ppid: 500, cmd: "" }, () => false)).toBe(true);
    expect(isOrphan({ pid: 1, ppid: 500, cmd: "" }, () => true)).toBe(false);
  });

  it("detecta processo vivo e inexistente", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(2 ** 22 + 12345)).toBe(false);
  });
});
