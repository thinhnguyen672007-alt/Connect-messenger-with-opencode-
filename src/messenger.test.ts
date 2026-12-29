import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { MessengerClient, MessengerError } from "./messenger.js";

const TOKEN = "test-page-token-abc123";

type RecordedRequest = {
  url: string;
  authorization?: string;
  body: {
    recipient?: { id?: string };
    messaging_type?: string;
    message?: { text?: string };
  };
};
type Script = (res: ServerResponse) => void;

const requests: RecordedRequest[] = [];
let script: Script = () => {};

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  requests.push({ authorization: req.headers.authorization, url: req.url ?? "", body });
  script(res);
});

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
const baseUrl = `http://127.0.0.1:${address.port}`;

function tokenFrom(recorded: RecordedRequest): string | null {
  return new URL(recorded.url, baseUrl).searchParams.get("access_token");
}

async function capture(fn: () => Promise<unknown>): Promise<MessengerError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof MessengerError, "throws MessengerError");
    assert.ok(!String(err.message).includes(TOKEN), "error message does not leak token");
    assert.ok(!err.lastError.includes(TOKEN), "lastError does not leak token");
    return err;
  }
  assert.fail("expected MessengerError");
}

try {
  requests.length = 0;
  script = (res) => send(res, 200, { recipient_id: "user_1", message_id: "m_1" });
  const happy = new MessengerClient(baseUrl, TOKEN);
  const single = await happy.sendText("user_1", "hello");
  assert.deepEqual(single, { messageIds: ["m_1"], chunks: 1 });
  assert.equal(requests.length, 1, "one request per chunk");
  assert.equal(new URL(requests[0].url, baseUrl).pathname, "/me/messages");
  assert.equal(tokenFrom(requests[0]), null);
  assert.equal(requests[0].authorization, `Bearer ${TOKEN}`);
  const restricted = new MessengerClient(baseUrl, TOKEN, { ownerPsid: "user_1", secrets: ["server-secret"] });
  await assert.rejects(() => restricted.sendText("other", "old outbox row"), /owner/);
  await assert.rejects(() => restricted.sendText("user_1", "server-secret"), /credential/);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, {
    recipient: { id: "user_1" },
    messaging_type: "RESPONSE",
    message: { text: "hello" },
  });

  requests.length = 0;
  script = (res) => send(res, 200, { message_id: `m_${requests.length}` });
  const longText = Array.from({ length: 500 }, (_, i) => `word${i}`).join(" ");
  const split = await happy.sendText("user_2", longText);
  const texts = requests.map((r) => r.body.message?.text ?? "");
  assert.ok(texts.length >= 2, "splits into multiple chunks");
  for (const text of texts) {
    const length = Array.from(text).length;
    assert.ok(length > 0 && length <= 1900, `chunk length ${length}`);
  }
  assert.equal(texts.join(" "), longText, "preserves order and content");
  assert.deepEqual(split.messageIds, texts.map((_, i) => `m_${i + 1}`), "sequential requests");
  assert.equal(split.chunks, texts.length);

  const client = new MessengerClient(baseUrl, TOKEN);

  requests.length = 0;
  script = (res) => send(res, 200, { recipient_id: "user_1" });
  let err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "200 without message_id retryable");
  assert.match(err.lastError, /200 without message_id/);

  requests.length = 0;
  script = (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("not json{");
  };
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "malformed JSON retryable");

  requests.length = 0;
  script = (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"message_id":"m_');
    res.destroy();
  };
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "dropped response retryable");

  requests.length = 0;
  script = (res) => send(res, 200, { message_id: "m_should_not" });
  err = await capture(() => client.sendText("user_1", "   \n\t "));
  assert.equal(err.bucket, "permanent", "whitespace-only text is permanent");
  assert.equal(requests.length, 0, "empty reply sends no requests");

  requests.length = 0;
  script = (res) => send(res, 500, { error: "boom" });
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "HTTP 500 retryable");
  assert.match(err.lastError, /HTTP 500/);

  requests.length = 0;
  script = (res) =>
    send(res, 500, {
      error: { message: "server error", type: "OAuthException", code: 100 },
    });
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "HTTP 500 with graph code 100 retryable");

  requests.length = 0;
  script = (res) =>
    send(res, 400, {
      error: { message: "Invalid OAuth access token.", type: "OAuthException", code: 190 },
    });
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "fatal", "code 190 fatal");

  requests.length = 0;
  script = (res) =>
    send(res, 400, {
      error: { message: "Person unavailable", type: "OAuthException", code: 551 },
    });
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "permanent", "code 551 permanent");

  requests.length = 0;
  script = (res) =>
    send(res, 400, {
      error: {
        message: "bad param",
        type: "OAuthException",
        code: 100,
        error_subcode: 2018001,
      },
    });
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "permanent", "code 100/2018001 permanent");

  requests.length = 0;
  script = (res) =>
    send(res, 400, {
      error: { message: `bad token ${TOKEN}`, type: "OAuthException", code: 999 },
    });
  err = await capture(() => client.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "unlisted code retryable");
  assert.match(err.lastError, /graph:999\/0/);
  assert.match(err.lastError, /\[redacted\]/, "scrubs token from error");

  requests.length = 0;
  script = () => {};
  const timed = new MessengerClient(baseUrl, TOKEN, { timeoutMs: 50 });
  const start = Date.now();
  err = await capture(() => timed.sendText("user_1", "x"));
  assert.equal(err.bucket, "retryable", "timeout retryable");
  assert.match(err.lastError, /^network: /);
  assert.ok(Date.now() - start < 2000, "timeout aborts promptly");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

console.log("messenger ok");
