// File giúp chống trùng lặp tin nhắn 
// Mỗi message có một mid(message ID) riêng 
// Mỗi mid của 1 message sẽ được lưu trong ram vfa sẽ lưu tối đa 10000 mid trong ram 
// Khi một mid mới vào thì server sẽ tra mã đó trục triếp trong Map bằng entries.get(mid) 
// Có thẻ hiểu cách tra này giống hash map -> Từ đó giúp tránh trùng lặp message 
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
    ttlMs = 24 * 60 * 60 * 1000,// mỗi mid được lưu trữ tối đa 24h 
    now = Date.now,
    maxEntries = 10_000, // Có thể lưu 10000 mã mid trong ram 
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
