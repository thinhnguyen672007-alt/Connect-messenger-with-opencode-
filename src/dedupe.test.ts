import assert from "node:assert/strict";
import { DedupeStore } from "./dedupe.js";

let now = 0;
const store = new DedupeStore({ ttlMs: 100, now: () => now });

assert.equal(store.markIfNew("m1"), true, "first seen mid is new");
assert.equal(store.markIfNew("m1"), false, "immediate repeat is duplicate");

now = 99;
assert.equal(store.markIfNew("m1"), false, "duplicate before expiry does not extend TTL");

now = 100;
assert.equal(store.markIfNew("m1"), true, "entry expires at the original TTL boundary");

const emptyStore = new DedupeStore({ ttlMs: 100, now: () => now });
assert.equal(emptyStore.markIfNew(""), true, "empty mid is never suppressed");
assert.equal(emptyStore.markIfNew(""), true, "empty mid stays unknown");
assert.equal(emptyStore.size, 0, "empty mid is not stored");

console.log("dedupe ok");
