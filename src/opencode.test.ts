import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { OpenCodeClient } from "./opencode.js";

type MessageScript = (res: ServerResponse) => void;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const deletions: string[] = [];
let sessionCounter = 0;
let messageScript: MessageScript = () => {};

const server = createServer((req, res) => {
  const url = req.url ?? "";
  if (req.method === "POST" && url === "/session") {
    send(res, 200, { id: `ses_${++sessionCounter}` });
    return;
  }
  const messageMatch = url.match(/^\/session\/([^/]+)\/message$/);
  if (req.method === "POST" && messageMatch) {
    messageScript(res);
    return;
  }
  const sessionMatch = url.match(/^\/session\/([^/]+)$/);
  if (req.method === "DELETE" && sessionMatch) {
    deletions.push(sessionMatch[1]);
    send(res, 200, {});
    return;
  }
  send(res, 404, { error: "not found" });
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
const baseUrl = `http://127.0.0.1:${address.port}`;

try {
  messageScript = (res) =>
    send(res, 200, {
      info: { finish: "stop", tokens: { total: 42 } },
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "secret thoughts" },
        { type: "text", text: "Hello " },
        { type: "text", text: "world" },
        { type: "step-finish" },
      ],
    });
  const happy = new OpenCodeClient(baseUrl);
  const result = await happy.generateReply("hi");
  assert.equal(result.replyText, "Hello world", "concatenates text parts only");
  assert.equal(result.tokens, 42, "reads total tokens");
  assert.equal(result.finish, "stop", "reports finish");
  assert.equal(deletions.length, 1, "session deleted once");
  assert.equal(deletions[0], result.sessionId, "deletes the created session");

  messageScript = (res) => {
    res.writeHead(500);
    res.end();
  };
  await assert.rejects(
    () => new OpenCodeClient(baseUrl).generateReply("x"),
    /HTTP 500/,
    "HTTP 500 fails the job",
  );

  messageScript = (res) =>
    send(res, 200, {
      info: { finish: "error", tokens: { total: 5 } },
      parts: [{ type: "text", text: "partial" }],
    });
  await assert.rejects(
    () => new OpenCodeClient(baseUrl).generateReply("x"),
    /finish error/,
    "finish error fails even with partial text",
  );

  messageScript = (res) =>
    send(res, 200, {
      info: { finish: "stop", tokens: { total: 1 } },
      parts: [{ type: "reasoning", text: "hmm" }],
    });
  await assert.rejects(
    () => new OpenCodeClient(baseUrl).generateReply("x"),
    /empty reply/,
    "no text parts fails",
  );

  messageScript = (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not json{");
  };
  await assert.rejects(
    () => new OpenCodeClient(baseUrl).generateReply("x"),
    "malformed JSON fails",
  );

  messageScript = (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
  };
  await assert.rejects(
    () => new OpenCodeClient(baseUrl, { timeoutMs: 100 }).generateReply("x"),
    "stalled response body times out even after headers",
  );

  messageScript = () => {};
  await assert.rejects(
    () => new OpenCodeClient(baseUrl, { timeoutMs: 50 }).generateReply("x"),
    "hanging message aborts",
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

console.log("opencode ok");
