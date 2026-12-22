import { openDb } from "../src/db.js";
import { MessengerClient } from "../src/messenger.js";
import { SqliteStore } from "../src/store.js";

const dbPath = process.env.DB_PATH;
const outboxId = Number(process.env.OUTBOX_ID);
const graphUrl = process.env.FB_GRAPH_URL;
const token = process.env.PAGE_ACCESS_TOKEN;

if (!dbPath || !Number.isInteger(outboxId) || !graphUrl || !token) {
  console.error("missing env: DB_PATH, OUTBOX_ID, FB_GRAPH_URL, PAGE_ACCESS_TOKEN");
  process.exit(2);
}

const db = openDb(dbPath);
const store = new SqliteStore(db);
const row = store.getOutboxRow(outboxId);
if (!row) {
  console.error(`outbox row ${outboxId} not found`);
  process.exit(2);
}

const client = new MessengerClient(graphUrl, token, { timeoutMs: 5000 });
await client.sendText(row.recipientId, row.replyText);
process.kill(process.pid, "SIGKILL");
