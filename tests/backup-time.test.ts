import { describe, expect, it } from "vitest";
import { dayKey, formatId, isValidTimeZone, isoWeekKey, monthKey, parseId, zonedParts, zonedToUtc } from "../src/engine/backup/time";

const RECIFE = "America/Recife";
const at = (iso: string) => Date.parse(iso);

describe("tempo e fuso horário", () => {
  it("converte UTC para o horário local", () => {
    expect(zonedParts(at("2026-12-04T06:00:00Z"), RECIFE)).toMatchObject({ y: 2026, m: 12, d: 4, hh: 3, mm: 0 });
  });

  it("o dia local muda à meia-noite local, não à meia-noite UTC", () => {
    expect(dayKey(at("2026-12-04T02:59:59Z"), RECIFE)).toBe("2026-12-03");
    expect(dayKey(at("2026-12-04T03:00:00Z"), RECIFE)).toBe("2026-12-04");
    expect(dayKey(at("2026-12-04T02:59:59Z"), "UTC")).toBe("2026-12-04");
  });

  it("chaves de mês e de semana ISO", () => {
    expect(monthKey(at("2026-12-31T12:00:00Z"), RECIFE)).toBe("2026-12");
    expect(isoWeekKey(at("2026-01-01T12:00:00Z"), "UTC")).toBe("2026-W01");
    expect(isoWeekKey(at("2024-12-30T12:00:00Z"), "UTC")).toBe("2025-W01");
    expect(isoWeekKey(at("2021-01-03T12:00:00Z"), "UTC")).toBe("2020-W53");
    expect(isoWeekKey(at("2026-12-04T12:00:00Z"), "UTC")).toBe("2026-W49");
    expect(isoWeekKey(at("2026-11-30T12:00:00Z"), "UTC")).toBe("2026-W49");
    expect(isoWeekKey(at("2026-11-29T12:00:00Z"), "UTC")).toBe("2026-W48");
  });

  it("converte horário local para UTC, inclusive com horário de verão", () => {
    expect(zonedToUtc(2026, 12, 4, 3, 0, RECIFE)).toBe(at("2026-12-04T06:00:00Z"));
    expect(zonedToUtc(2026, 7, 1, 3, 0, "America/New_York")).toBe(at("2026-07-01T07:00:00Z"));
    expect(zonedToUtc(2026, 1, 1, 3, 0, "America/New_York")).toBe(at("2026-01-01T08:00:00Z"));
  });

  it("ids de backup fazem ida e volta", () => {
    const ms = at("2026-12-04T06:07:08Z");
    expect(formatId(ms)).toBe("20261204T060708Z");
    expect(parseId("20261204T060708Z")).toBe(ms);
    expect(parseId("lixo")).toBeNull();
  });

  it("valida fuso horário", () => {
    expect(isValidTimeZone(RECIFE)).toBe(true);
    expect(isValidTimeZone("Marte/Olympus")).toBe(false);
  });
});
