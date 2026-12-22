import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { probeRedis } from "./redis.js";

const dead = await probeRedis("redis://127.0.0.1:1");
assert.equal(dead, "no", "probe against a dead port returns no");

const sockets: Socket[] = [];
const silent = createServer((socket) => {
  sockets.push(socket);
});
await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
const address = silent.address();
if (address === null || typeof address === "string") throw new Error("no port");

const started = Date.now();
const timedOut = await probeRedis(`redis://127.0.0.1:${address.port}`, { timeoutMs: 150 });
assert.equal(timedOut, "no", "probe against a silent port returns no");
assert.ok(Date.now() - started < 2000, "probe does not block for long");

for (const socket of sockets) socket.destroy();
await new Promise<void>((resolve) => silent.close(() => resolve()));

console.log("redis ok");
