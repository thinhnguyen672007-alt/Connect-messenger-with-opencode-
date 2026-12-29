import assert from "node:assert/strict";
import { authorize } from "./access.js";

const job = { pageId: "P", senderId: "A", mid: "m", text: "/code sửa README", timestamp: Date.now() };
const access = { pageId: "P", ownerPsid: "A", pairingCode: "abc" };
const locked = { pageId: "P", pairingCode: "abc" };
assert.deepEqual(authorize(job, access), { kind: "code", text: "sửa README" });
assert.equal(authorize({ ...job, text: "/pair abc" }, locked).kind, "pair");
assert.equal(authorize({ ...job, text: "/pair abc" }, access).kind, "ignore");
assert.equal(authorize({ ...job, text: "/pair xyz" }, locked).kind, "ignore");
assert.equal(authorize({ ...job, text: "/pair abc", pageId: "other" }, locked).kind, "ignore");
for (const config of [{}, locked, { ownerPsid: "A" }, { ...access, ownerPsid: "B" }, { ...access, pageId: "Q" }]) {
  assert.equal(authorize(job, config).kind, "ignore");
}
for (const text of ["hello", "/codex x", "/code  ", "/code", "/pair abc"]) {
  assert.equal(authorize({ ...job, text }, access).kind, "ignore");
}
assert.equal(authorize({ ...job, timestamp: 0 }, access).kind, "ignore");
console.log("access ok");
