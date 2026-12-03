type DedupeOptions = {
  ttlMs?: number;
  now?: () => number;
  maxEntries?: number;
};

export class DedupeStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, number>();

  constructor({
    ttlMs = 24 * 60 * 60 * 1000,
    now = Date.now,
    maxEntries = 10_000,
  }: DedupeOptions = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.maxEntries = maxEntries;
  }

  markIfNew(mid: string): boolean {
    if (!mid) return true;

    // Check-and-set is synchronous so interleaved calls cannot both see a miss.
    const timestamp = this.now();
    const seenAt = this.entries.get(mid);
    if (seenAt !== undefined && timestamp - seenAt < this.ttlMs) {
      return false;
    }

    this.entries.delete(mid);
    this.entries.set(mid, timestamp);

    if (this.entries.size > this.maxEntries) {
      this.prune();
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next().value as string;
        this.entries.delete(oldest);
      }
    }

    return true;
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const timestamp = this.now();
    for (const [mid, seenAt] of this.entries) {
      if (timestamp - seenAt >= this.ttlMs) {
        this.entries.delete(mid);
      }
    }
  }
}
