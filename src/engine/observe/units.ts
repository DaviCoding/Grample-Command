const UNITS: Record<string, number> = {
  b: 1,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
  tb: 1000 ** 4,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

/** "20.5MiB" -> bytes. Devolve null para "--" e valores que não são tamanho. */
export function parseBytes(text: string | undefined | null): number | null {
  if (!text) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]*)\s*$/.exec(text);
  if (!m) return null;
  const factor = UNITS[(m[2] || "b").toLowerCase()];
  if (factor === undefined) return null;
  return Math.round(Number(m[1]) * factor);
}

/** "12.34%" -> 12.34. Devolve null para "--". */
export function parsePercent(text: string | undefined | null): number | null {
  if (!text) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(text);
  return m ? Number(m[1]) : null;
}

/** "1.2kB / 3.4MB" -> [1200, 3400000] */
export function parsePair(text: string | undefined | null): [number | null, number | null] {
  const [a, b] = (text ?? "").split("/");
  return [parseBytes(a), parseBytes(b)];
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}
