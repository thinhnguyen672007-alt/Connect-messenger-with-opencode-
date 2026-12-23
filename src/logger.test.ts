import assert from "node:assert/strict";
import { createLogger, isLogLevel } from "./logger.js";
import type { LogLevel } from "./logger.js";

type Line = { line: string; level: LogLevel };

function capture(options: Parameters<typeof createLogger>[0] = {}): {
  lines: Line[];
  logger: ReturnType<typeof createLogger>;
} {
  const lines: Line[] = [];
  const logger = createLogger({
    ...options,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    write: (line, level) => lines.push({ line, level }),
  });
  return { lines, logger };
}

function parsed(entry: Line): Record<string, unknown> {
  const value = JSON.parse(entry.line) as Record<string, unknown>;
  assert.equal(typeof value.ts, "string", "timestamp is present");
  assert.equal(typeof value.level, "string", "level is present");
  assert.equal(typeof value.msg, "string", "msg is present");
  return value;
}

try {
  assert.equal(isLogLevel("info"), true);
  assert.equal(isLogLevel("trace"), false);

  const { lines, logger } = capture({ level: "debug", secrets: ["super-secret", "page-token"] });
  logger.debug("debug message", { nested: { a: 1 }, count: 2 });
  logger.info("info message");
  logger.warn("warn message");
  logger.error("error message");

  assert.equal(lines.length, 4);
  const debug = parsed(lines[0]);
  assert.equal(debug.ts, "2026-01-02T03:04:05.000Z");
  assert.equal(debug.level, "debug");
  assert.equal(debug.msg, "debug message");
  assert.deepEqual(debug.nested, { a: 1 });
  assert.equal(debug.count, 2);
  assert.equal(lines[0].level, "debug");
  assert.equal(parsed(lines[1]).level, "info");
  assert.equal(parsed(lines[2]).level, "warn");
  assert.equal(parsed(lines[3]).level, "error");
  assert.equal(lines[2].level, "warn");
  assert.equal(lines[3].level, "error");

  const filteredLines: Line[] = [];
  const filtered = createLogger({
    level: "info",
    write: (line, level) => filteredLines.push({ line, level }),
  });
  filtered.debug("hidden");
  filtered.info("shown");
  assert.equal(filteredLines.length, 1, "debug is filtered at info level");
  assert.equal(parsed(filteredLines[0]).msg, "shown");

  const redactedLogger = capture({
    secrets: ["super-secret", "page-token"],
    level: "info",
  });
  redactedLogger.logger.info("leaking super-secret and page-token here", {
    token: "abc",
    access_token: "xyz",
    nested: { password: "pw", page: "page-token" },
    tokens: 42,
    list: ["super-secret"],
    note: "raw super-secret",
  });
  const redacted = parsed(redactedLogger.lines[0]);
  assert.equal(redacted.msg, "leaking [redacted] and [redacted] here");
  assert.equal(redacted.token, "[redacted]");
  assert.equal(redacted.access_token, "[redacted]");
  assert.deepEqual(redacted.nested, { password: "[redacted]", page: "[redacted]" });
  assert.equal(redacted.tokens, 42, "token count is not redacted");
  assert.deepEqual(redacted.list, ["[redacted]"]);
  assert.equal(redacted.note, "raw [redacted]");
  assert.ok(!redactedLogger.lines[0].line.includes("super-secret"));
  assert.ok(!redactedLogger.lines[0].line.includes("page-token"));

  redactedLogger.lines.length = 0;
  redactedLogger.logger.warn("GET /me?access_token=secret123 and Authorization: Bearer secret456");
  const generic = parsed(redactedLogger.lines[0]);
  assert.ok(!String(generic.msg).includes("secret123"));
  assert.ok(!String(generic.msg).includes("secret456"));
  assert.match(String(generic.msg), /access_token=\[redacted\]/);
  assert.match(String(generic.msg), /Bearer \[redacted\]/);

  redactedLogger.lines.length = 0;
  redactedLogger.logger.error("boom", { error: new Error("failed with super-secret") });
  const withError = parsed(redactedLogger.lines[0]);
  const errorField = withError.error as { name: string; message: string; stack?: string };
  assert.equal(errorField.name, "Error");
  assert.equal(errorField.message, "failed with [redacted]");
  assert.ok(!JSON.stringify(errorField).includes("super-secret"));

  redactedLogger.lines.length = 0;
  const child = redactedLogger.logger.child({ component: "worker", requestId: "r1" });
  child.info("child event", { extra: true });
  const childRecord = parsed(redactedLogger.lines[0]);
  assert.equal(childRecord.component, "worker");
  assert.equal(childRecord.requestId, "r1");
  assert.equal(childRecord.extra, true);

  redactedLogger.lines.length = 0;
  redactedLogger.logger.info("reserved", { level: "fake", msg: "fake", ts: "fake" });
  const reserved = parsed(redactedLogger.lines[0]);
  assert.equal(reserved.level, "info");
  assert.equal(reserved.msg, "reserved");
  assert.equal(reserved.ts, "2026-01-02T03:04:05.000Z");

  console.log("logger ok");
} catch (err) {
  console.error(err);
  process.exitCode = 1;
}
