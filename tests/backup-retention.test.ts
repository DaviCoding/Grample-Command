import { describe, expect, it } from "vitest";
import { needsPromotion, planRetention, type SetRef, type Tier } from "../src/engine/backup/retention";
import { formatId } from "../src/engine/backup/time";

const TZ = "America/Recife";
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-04T06:00:00Z");
const POLICY = { daily: 7, weekly: 4, monthly: 12 };

const set = (tier: Tier, createdAt: number, complete = true): SetRef => ({ tier, id: formatId(createdAt), createdAt, complete });
const ids = (sets: { id: string }[]) => sets.map((s) => s.id).sort();

describe("retenção", () => {
  it("diário: mantém os 7 dias mais recentes e remove o resto", () => {
    const sets = Array.from({ length: 10 }, (_, i) => set("daily", T0 - i * DAY));
    const plan = planRetention(sets, POLICY, T0, TZ);
    expect(plan.keep).toHaveLength(7);
    expect(plan.remove).toHaveLength(3);
    expect(ids(plan.remove.map((r) => r.set))).toEqual(ids(sets.slice(7)));
  });

  it("vários backups no mesmo dia: fica só o mais novo", () => {
    const sameDay = [set("daily", T0), set("daily", T0 + 3_600_000), set("daily", T0 + 7_200_000)];
    const plan = planRetention(sameDay, POLICY, T0 + 8_000_000, TZ);
    expect(plan.keep.map((s) => s.createdAt)).toEqual([T0 + 7_200_000]);
    expect(plan.remove).toHaveLength(2);
    expect(plan.remove.every((r) => /mesmo período/.test(r.reason))).toBe(true);
  });

  it("semanal mantém 4 semanas e mensal mantém 12 meses", () => {
    const weekly = Array.from({ length: 6 }, (_, i) => set("weekly", T0 - i * 7 * DAY));
    const monthly = Array.from({ length: 14 }, (_, i) => set("monthly", T0 - i * 31 * DAY));
    const plan = planRetention([...weekly, ...monthly], POLICY, T0, TZ);
    expect(plan.keep.filter((s) => s.tier === "weekly")).toHaveLength(4);
    expect(plan.keep.filter((s) => s.tier === "monthly")).toHaveLength(12);
    expect(plan.remove).toHaveLength(2 + 2);
  });

  it("as camadas são independentes: o mesmo backup pode existir em várias", () => {
    const base = set("daily", T0);
    const plan = planRetention([base, { ...base, tier: "weekly" }, { ...base, tier: "monthly" }], POLICY, T0, TZ);
    expect(plan.keep).toHaveLength(3);
    expect(plan.remove).toHaveLength(0);
  });

  it("incompleto recente é preservado; incompleto antigo é removido", () => {
    const fresh = set("daily", T0 - 3_600_000, false);
    const stale = set("daily", T0 - 2 * DAY, false);
    const plan = planRetention([fresh, stale, set("daily", T0)], POLICY, T0, TZ);
    expect(plan.keep).toContain(fresh);
    expect(plan.remove.map((r) => r.set)).toEqual([stale]);
    expect(plan.remove[0]!.reason).toBe("incompleto");
  });

  it("nunca remove o backup completo mais recente", () => {
    const only = set("daily", T0);
    const plan = planRetention([only], { daily: 1, weekly: 1, monthly: 1 }, T0 + 400 * DAY, TZ);
    expect(plan.keep).toEqual([only]);
    expect(plan.remove).toEqual([]);
  });

  it("períodos sem backup não contam: uma pausa não apaga o histórico", () => {
    const old = Array.from({ length: 3 }, (_, i) => set("daily", T0 - (30 + i) * DAY));
    const plan = planRetention(old, POLICY, T0, TZ);
    expect(plan.keep).toHaveLength(3);
    expect(plan.remove).toHaveLength(0);
  });

  it("promoção: só quando não há conjunto da camada no período atual", () => {
    const monday = Date.parse("2026-11-30T09:00:00Z");
    const weekly = [set("weekly", monday)];
    expect(needsPromotion("weekly", weekly, Date.parse("2026-12-04T06:00:00Z"), TZ)).toBe(false);
    expect(needsPromotion("weekly", weekly, Date.parse("2026-12-07T06:00:00Z"), TZ)).toBe(true);
    expect(needsPromotion("monthly", [set("monthly", Date.parse("2026-12-01T06:00:00Z"))], Date.parse("2026-12-31T20:00:00Z"), TZ)).toBe(false);
    expect(needsPromotion("monthly", [set("monthly", Date.parse("2026-12-01T06:00:00Z"))], Date.parse("2027-01-01T06:00:00Z"), TZ)).toBe(true);
    expect(needsPromotion("weekly", [set("weekly", monday, false)], monday, TZ)).toBe(true);
    expect(needsPromotion("monthly", [], T0, TZ)).toBe(true);
  });
});
