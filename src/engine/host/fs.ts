import { existsSync, readFileSync, statfsSync } from "node:fs";

export interface FsPort {
  exists(path: string): boolean;
  read(path: string): string | null;
  freeBytes(path: string): number | null;
}

export const realFs: FsPort = {
  exists: (p) => existsSync(p),
  read: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
  freeBytes: (p) => {
    try {
      const s = statfsSync(p);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  },
};
