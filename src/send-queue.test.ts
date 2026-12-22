import assert from "node:assert/strict";
import {
  isSendJobData,
  sendJobId,
  SEND_JOB_VERSION,
  SEND_QUEUE_NAME,
} from "./send-queue.js";

assert.equal(SEND_QUEUE_NAME, "messenger.send");
assert.equal(SEND_JOB_VERSION, 1);
assert.equal(sendJobId(42), "send-42", "job id is deterministic per outbox row");

assert.equal(isSendJobData({ v: 1, outboxId: 7 }), true, "valid payload accepted");
assert.equal(isSendJobData({ v: 1, outboxId: 0 }), false, "zero outbox id rejected");
assert.equal(isSendJobData({ v: 1, outboxId: -3 }), false, "negative outbox id rejected");
assert.equal(isSendJobData({ v: 1, outboxId: 1.5 }), false, "fractional outbox id rejected");
assert.equal(isSendJobData({ v: 2, outboxId: 7 }), false, "unknown payload version rejected");
assert.equal(isSendJobData({ outboxId: 7 }), false, "missing payload version rejected");
assert.equal(isSendJobData(null), false, "null payload rejected");
assert.equal(isSendJobData("send:7"), false, "string payload rejected");

console.log("send-queue ok");
