type DedupeOptions = {
  ttlMs?: number;
  now?: () => number;
  maxEntries?: number;
};

export class DedupeStore {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, number>();

  constructor({ ttlMs = 24 * 60 * 60 * 1000, now = Date.now }: DedupeOptions = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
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
    return true;
  }

  get size(): number {
    return this.entries.size;
  }
}
