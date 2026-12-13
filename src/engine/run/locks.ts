export class LockManager {
  private held = new Map<string, string>();

  acquire(keys: string[], owner: string): { ok: true } | { ok: false; busy: string[] } {
    const busy = keys.filter((k) => this.held.has(k));
    if (busy.length) return { ok: false, busy };
    for (const k of keys) this.held.set(k, owner);
    return { ok: true };
  }

  release(owner: string): void {
    for (const [k, o] of [...this.held]) if (o === owner) this.held.delete(k);
  }

  holder(key: string): string | undefined {
    return this.held.get(key);
  }
}
