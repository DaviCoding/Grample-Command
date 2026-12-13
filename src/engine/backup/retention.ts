import { dayKey, isoWeekKey, monthKey } from "./time";

export type Tier = "daily" | "weekly" | "monthly";
export const TIERS: Tier[] = ["daily", "weekly", "monthly"];

export interface SetRef {
  tier: Tier;
  id: string;
  createdAt: number;
  complete: boolean;
}

export interface RetentionPolicy {
  daily: number;
  weekly: number;
  monthly: number;
}

export interface RetentionPlan {
  keep: SetRef[];
  remove: { set: SetRef; reason: string }[];
}

const PERIOD: Record<Tier, (ms: number, tz: string) => string> = {
  daily: dayKey,
  weekly: isoWeekKey,
  monthly: monthKey,
};

const INCOMPLETE_GRACE_MS = 24 * 60 * 60 * 1000;

export function periodKey(tier: Tier, ms: number, tz: string): string {
  return PERIOD[tier](ms, tz);
}

export function planRetention(sets: SetRef[], policy: RetentionPolicy, now: number, tz: string): RetentionPlan {
  const keep: SetRef[] = [];
  const remove: { set: SetRef; reason: string }[] = [];

  for (const tier of TIERS) {
    const own = sets.filter((s) => s.tier === tier);
    for (const s of own.filter((x) => !x.complete)) {
      if (now - s.createdAt > INCOMPLETE_GRACE_MS) remove.push({ set: s, reason: "incompleto" });
      else keep.push(s);
    }
    const byPeriod = new Map<string, SetRef[]>();
    for (const s of own.filter((x) => x.complete).sort((a, b) => b.createdAt - a.createdAt)) {
      const key = periodKey(tier, s.createdAt, tz);
      byPeriod.set(key, [...(byPeriod.get(key) ?? []), s]);
    }
    const periods = [...byPeriod.keys()].sort().reverse();
    periods.forEach((key, index) => {
      const [newest, ...older] = byPeriod.get(key)!;
      if (index < policy[tier]) keep.push(newest!);
      else remove.push({ set: newest!, reason: `fora da retenção (${tier}, ${policy[tier]})` });
      for (const o of older) remove.push({ set: o, reason: "mais antigo no mesmo período" });
    });
  }

  const newestComplete = sets.filter((s) => s.complete).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (newestComplete && !keep.includes(newestComplete)) {
    const idx = remove.findIndex((r) => r.set === newestComplete);
    if (idx >= 0) remove.splice(idx, 1);
    keep.push(newestComplete);
  }
  return { keep, remove };
}

export function needsPromotion(tier: "weekly" | "monthly", existing: SetRef[], now: number, tz: string): boolean {
  const current = periodKey(tier, now, tz);
  return !existing.some((s) => s.tier === tier && s.complete && periodKey(tier, s.createdAt, tz) === current);
}
