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

let capNow = 0;
const capped = new DedupeStore({ ttlMs: 1000, now: () => capNow, maxEntries: 2 });

assert.equal(capped.markIfNew("a"), true);
capNow = 1;
assert.equal(capped.markIfNew("b"), true);
capNow = 2;
assert.equal(capped.markIfNew("c"), true);
assert.equal(capped.size, 2, "size never exceeds maxEntries");
assert.equal(capped.markIfNew("a"), true, "oldest entry was evicted");
assert.equal(capped.size, 2, "size stays at maxEntries after eviction");

let pruneNow = 0;
const pruned = new DedupeStore({ ttlMs: 100, now: () => pruneNow, maxEntries: 2 });

assert.equal(pruned.markIfNew("old1"), true);
assert.equal(pruned.markIfNew("old2"), true);
pruneNow = 100;
assert.equal(pruned.markIfNew("fresh"), true);
assert.equal(pruned.size, 1, "expired entries removed by prune");
assert.equal(pruned.markIfNew("fresh"), false, "fresh entry survived prune");

console.log("dedupe ok");
