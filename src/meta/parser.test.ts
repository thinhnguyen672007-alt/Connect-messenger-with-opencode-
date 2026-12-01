import assert from "node:assert/strict";
import { extractMessages } from "./parser.js";

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_1",
      time: 1,
      messaging: [
        {
          sender: { id: "USER_1" },
          recipient: { id: "PAGE_1" },
          timestamp: 123,
          message: { mid: "mid.1", text: "hello" },
        },
        {
          sender: { id: "USER_2" },
          timestamp: 124,
          message: { mid: "mid.2", text: "echo", is_echo: true },
        },
        {
          sender: { id: "USER_3" },
          timestamp: 125,
          message: { mid: "mid.3" },
        },
        {
          timestamp: 126,
          message: { mid: "mid.4", text: "no sender" },
        },
      ],
    },
  ],
};

assert.deepEqual(extractMessages(payload), [
  {
    senderId: "USER_1",
    pageId: "PAGE_1",
    mid: "mid.1",
    text: "hello",
    timestamp: 123,
  },
]);

assert.deepEqual(extractMessages({ object: "page", entry: [] }), []);
assert.deepEqual(extractMessages({ object: "user", entry: [] }), []);
assert.deepEqual(extractMessages({ object: "page", entry: "bad" }), []);

console.log("parser ok");
