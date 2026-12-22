import type { DatabaseSync } from "node:sqlite";
import type { MessengerMessage } from "./types.js";

const TTL_MS = 24 * 60 * 60 * 1000;

export type OutboxRow = {
  id: number;
  mid: string;
  recipientId: string;
  replyText: string;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
  sourceTimestamp: number | null;
};

type RawOutboxRow = {
  id: number;
  mid: string;
  recipient_id: string;
  reply_text: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
  source_ts: number | null;
};

const OUTBOX_SELECT = `SELECT
   outbox.id AS id,
   outbox.mid AS mid,
   outbox.recipient_id AS recipient_id,
   outbox.reply_text AS reply_text,
   outbox.status AS status,
   outbox.attempts AS attempts,
   outbox.last_error AS last_error,
   outbox.created_at AS created_at,
   outbox.updated_at AS updated_at,
   outbox.sent_at AS sent_at,
   messages.message_timestamp AS source_ts
 FROM outbox
 LEFT JOIN messages ON messages.mid = outbox.mid`;

function mapOutboxRow(row: RawOutboxRow): OutboxRow {
  return {
    id: row.id,
    mid: row.mid,
    recipientId: row.recipient_id,
    replyText: row.reply_text,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sentAt: row.sent_at,
    sourceTimestamp: row.source_ts,
  };
}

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

  completeWithReply(mid: string, recipientId: string, replyText: string): number {
    const timestamp = this.now();
    this.db.exec("BEGIN");
    try {
      const inserted = this.db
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
      return Number(inserted.lastInsertRowid);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listPendingOutbox(limit: number): OutboxRow[] {
    const rows = this.db
      .prepare(
        `${OUTBOX_SELECT}
         WHERE outbox.status = 'pending'
         ORDER BY outbox.created_at ASC, outbox.id ASC
         LIMIT ?`,
      )
      .all(limit) as RawOutboxRow[];
    return rows.map(mapOutboxRow);
  }

  getOutboxRow(id: number): OutboxRow | undefined {
    const row = this.db
      .prepare(`${OUTBOX_SELECT} WHERE outbox.id = ?`)
      .get(id) as RawOutboxRow | undefined;
    return row ? mapOutboxRow(row) : undefined;
  }

  listPendingOutboxIds(): number[] {
    const rows = this.db
      .prepare("SELECT id FROM outbox WHERE status = 'pending' ORDER BY id ASC")
      .all() as Array<{ id: number }>;
    return rows.map((row) => row.id);
  }

  listFailedOutbox(): OutboxRow[] {
    const rows = this.db
      .prepare(`${OUTBOX_SELECT} WHERE outbox.status = 'failed' ORDER BY outbox.id ASC`)
      .all() as RawOutboxRow[];
    return rows.map(mapOutboxRow);
  }

  requeueOutbox(id: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox
         SET status = 'pending', attempts = 0, last_error = NULL, updated_at = ?
         WHERE id = ? AND status = 'failed'`,
      )
      .run(this.now(), id);
    return Number(result.changes) === 1;
  }

  markOutboxSent(id: number): void {
    const timestamp = this.now();
    this.db
      .prepare(
        "UPDATE outbox SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(timestamp, timestamp, id);
  }

  recordOutboxFailure(
    id: number,
    error: string,
    { terminal, maxAttempts }: { terminal: boolean; maxAttempts: number },
  ): { attempts: number; status: string } {
    const row = this.db
      .prepare("SELECT attempts FROM outbox WHERE id = ?")
      .get(id) as { attempts: number } | undefined;
    const attempts = row ? row.attempts : 0;
    const newAttempts = attempts + 1;
    const status = terminal || newAttempts >= maxAttempts ? "failed" : "pending";
    const lastError = error.slice(0, 500);
    this.db
      .prepare(
        "UPDATE outbox SET attempts = ?, last_error = ?, status = ?, updated_at = ? WHERE id = ?",
      )
      .run(newAttempts, lastError, status, this.now(), id);
    return { attempts: newAttempts, status };
  }

  markOutboxExpired(id: number): void {
    this.db
      .prepare(
        "UPDATE outbox SET status = 'failed', last_error = 'response_window_expired', updated_at = ? WHERE id = ?",
      )
      .run(this.now(), id);
  }

  countPendingOutbox(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM outbox WHERE status = 'pending'")
      .get() as { count: number };
    return row.count;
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
