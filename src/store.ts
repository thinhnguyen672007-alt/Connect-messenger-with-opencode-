import type { DatabaseSync } from "node:sqlite";
import type { MessengerMessage } from "./types.js";

const TTL_MS = 24 * 60 * 60 * 1000;

export class SqliteStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private lastPruneMs: number;

  constructor(db: DatabaseSync, { now = Date.now }: { now?: () => number } = {}) {
    this.db = db;
    this.now = now;
    this.lastPruneMs = now();
  }

  accept(message: MessengerMessage): boolean {
    const timestamp = this.now();
    if (timestamp - this.lastPruneMs >= TTL_MS) {
      this.pruneExpired();
      this.lastPruneMs = timestamp;
    }

    this.db.exec("BEGIN");
    try {
      const result = this.db
        .prepare("INSERT OR IGNORE INTO processed_events (mid, received_at) VALUES (?, ?)")
        .run(message.mid, timestamp);
      const fresh = Number(result.changes) === 1;
      if (fresh) {
        this.db
          .prepare(
            `INSERT INTO messages
              (mid, sender_id, page_id, text, message_timestamp, received_at, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            message.mid,
            message.senderId,
            message.pageId,
            message.text,
            message.timestamp,
            timestamp,
          );
      }
      this.db.exec("COMMIT");
      return fresh;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  pruneExpired(): void {
    const cutoff = this.now() - TTL_MS;
    this.db.prepare("DELETE FROM processed_events WHERE received_at < ?").run(cutoff);
    this.db.prepare("DELETE FROM messages WHERE received_at < ?").run(cutoff);
  }

  markProcessed(mid: string): void {
    this.db.prepare("UPDATE messages SET processed_at = ? WHERE mid = ?").run(this.now(), mid);
  }

  completeWithReply(mid: string, recipientId: string, replyText: string): void {
    const timestamp = this.now();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO outbox
            (mid, recipient_id, reply_text, status, attempts, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
        )
        .run(mid, recipientId, replyText, timestamp, timestamp);
      this.db
        .prepare("UPDATE messages SET processed_at = ? WHERE mid = ?")
        .run(timestamp, mid);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  countUnprocessed(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM messages WHERE processed_at IS NULL")
      .get() as { count: number };
    return row.count;
  }

  get size(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM processed_events")
      .get() as { count: number };
    return row.count;
  }
}
