import { describe, expect, it } from "vitest";
import { detectHost, resolveProfile, type HostProbe } from "../src/engine/host/profile";

const probe = (platform: NodeJS.Platform, files: Record<string, string> = {}, env: Record<string, string> = {}): HostProbe => ({
  platform,
  arch: "x64",
  exists: (p) => p in files,
  read: (p) => files[p] ?? null,
  env,
});

describe("perfil de ambiente", () => {
  it("Windows é dev", () => {
    const p = resolveProfile(detectHost(probe("win32")));
    expect(p.id).toBe("windows-dev");
    expect(p.allowedModes).toEqual(["dev", "prod"]);
    expect(p.discouragedModes).toEqual(["prod"]);
  });

  it("macOS é dev", () => {
    expect(resolveProfile(detectHost(probe("darwin"))).id).toBe("macos-dev");
  });

  it("Linux comum é servidor e só permite produção", () => {
    const p = resolveProfile(detectHost(probe("linux")));
    expect(p.id).toBe("linux-server");
    expect(p.role).toBe("server");
    expect(p.roleSource).toBe("detected");
    expect(p.allowedModes).toEqual(["prod"]);
  });

  it("detecta container por /.dockerenv e por cgroup", () => {
    expect(detectHost(probe("linux", { "/.dockerenv": "" })).runtime).toBe("container");
    expect(detectHost(probe("linux", { "/proc/1/cgroup": "0::/docker/abc" })).runtime).toBe("container");
    expect(detectHost(probe("linux")).runtime).toBe("host");
  });

  it("detecta WSL e trata como dev", () => {
    const byVersion = detectHost(probe("linux", { "/proc/version": "Linux 5.15 microsoft-standard-WSL2" }));
    expect(byVersion.wsl).toBe(true);
    expect(resolveProfile(byVersion).id).toBe("wsl-dev");
    expect(detectHost(probe("linux", {}, { WSL_DISTRO_NAME: "Ubuntu" })).wsl).toBe(true);
  });

  it("não considera container nem WSL fora do Linux", () => {
    const h = detectHost(probe("win32", { "/.dockerenv": "" }, { WSL_DISTRO_NAME: "x" }));
    expect(h.runtime).toBe("host");
    expect(h.wsl).toBe(false);
  });

  it("aceita override de papel e libera dev no servidor sob opção", () => {
    const host = detectHost(probe("linux"));
    const dev = resolveProfile(host, { role: "dev" });
    expect(dev.roleSource).toBe("override");
    expect(dev.id).toBe("linux-dev");
    const relaxed = resolveProfile(host, { allowDevOnServer: true });
    expect(relaxed.allowedModes).toEqual(["prod", "dev"]);
    expect(relaxed.discouragedModes).toEqual(["dev"]);
  });
});
