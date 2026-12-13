import { afterEach, describe, expect, it } from "vitest";
import { setRuntime } from "../src/server/runtime";
import { boot } from "./server-helpers";

afterEach(async () => setRuntime(null));

describe("agendador de backup no runtime", () => {
  it("não liga sozinho em máquina de desenvolvimento", async () => {
    const b = await boot({ backup: true, role: "dev" });
    expect(b.rt.scheduler).toBeNull();
    expect(b.rt.backup.last).toBeNull();
    await b.rt.dispose();
  });

  it("liga em servidor", async () => {
    const b = await boot({ backup: true, role: "server" });
    expect(b.rt.scheduler).not.toBeNull();
    await b.rt.dispose();
    expect(b.rt.scheduler).toBeNull();
  });

  it("liga em desenvolvimento só com scheduleOnDev", async () => {
    const b = await boot({ backup: true, role: "dev", scheduleOnDev: true });
    expect(b.rt.scheduler).not.toBeNull();
    await b.rt.dispose();
  });

  it("sem credenciais não há agendador", async () => {
    const b = await boot({ role: "server" });
    expect(b.rt.scheduler).toBeNull();
    await b.rt.dispose();
  });
});
