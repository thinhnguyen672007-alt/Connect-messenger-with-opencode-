import { openDb } from "../src/db.js";
import { SqliteStore } from "../src/store.js";

const [command, arg] = process.argv.slice(2);
const db = openDb(process.env.DB_PATH ?? "./data.db");
const store = new SqliteStore(db);

try {
  if (command === "list") {
    const rows = store.listFailedOutbox();
    if (rows.length === 0) {
      console.log("no failed outbox rows");
    } else {
      for (const row of rows) {
        console.log(
          JSON.stringify({
            id: row.id,
            mid: row.mid,
            attempts: row.attempts,
            last_error: row.lastError,
          }),
        );
      }
    }
  } else if (command === "requeue") {
    const id = Number(arg);
    if (!Number.isInteger(id) || id < 1) {
      console.error("usage: tsx scripts/dlq.ts requeue <outboxId>");
      process.exitCode = 1;
    } else if (!store.requeueOutbox(id)) {
      console.error(`outbox row ${id} not found or not failed`);
      process.exitCode = 1;
    } else {
      console.log(`requeued outbox row ${id}`);
    }
  } else {
    console.error("usage: tsx scripts/dlq.ts list | requeue <outboxId>");
    process.exitCode = 1;
  }
} finally {
  db.close();
}
