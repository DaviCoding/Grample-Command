import { describe, expect, it } from "vitest";
import { exec } from "../src/engine/host/shell";

const node = process.execPath;

describe("shell", () => {
  it("captura saída e código de retorno", async () => {
    const res = await exec(node, ["-e", "console.log('oi'); console.error('erro'); process.exit(3)"]);
    expect(res.code).toBe(3);
    expect(res.stdout.trim()).toBe("oi");
    expect(res.stderr.trim()).toBe("erro");
  });

  it("não interpreta metacaracteres de shell nos argumentos", async () => {
    const res = await exec(node, ["-e", "console.log(process.argv[1])", "a & echo hacked; $(whoami) | cat"]);
    expect(res.stdout.trim()).toBe("a & echo hacked; $(whoami) | cat");
  });

  it("devolve 127 quando o comando não existe", async () => {
    const res = await exec("comando-que-nao-existe-xyz", []);
    expect(res.code).toBe(127);
    expect(res.stderr.length).toBeGreaterThan(0);
  });

  it("aplica timeout", async () => {
    const res = await exec(node, ["-e", "setTimeout(()=>{}, 10000)"], { timeoutMs: 200 });
    expect(res.timedOut).toBe(true);
    expect(res.code).not.toBe(0);
  });

  it("entrega linhas completas ao callback", async () => {
    const lines: string[] = [];
    await exec(node, ["-e", "process.stdout.write('a\\nb'); process.stdout.write('c\\n')"], { onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["a", "bc"]);
  });

  it("usa cwd e env informados", async () => {
    const res = await exec(node, ["-e", "console.log(process.cwd() + '|' + process.env.FOO)"], { cwd: process.cwd(), env: { FOO: "bar" } });
    expect(res.stdout.trim()).toBe(`${process.cwd()}|bar`);
  });
});
