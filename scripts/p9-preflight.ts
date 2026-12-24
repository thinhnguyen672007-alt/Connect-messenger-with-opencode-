import fs from "node:fs";
import { runPreflight } from "../src/preflight.js";
import { createRedisConnection } from "../src/redis.js";

if (typeof process.loadEnvFile === "function" && fs.existsSync(".env")) {
  try {
    process.loadEnvFile(".env");
  } catch {
    console.warn("warning: could not load .env");
  }
}

function argValue(args: string[], name: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = args.indexOf(name);
  if (index >= 0) return args[index + 1];
  return undefined;
}

const args = process.argv.slice(2);
const publicUrl = argValue(args, "--url") ?? process.env.PUBLIC_URL;

const report = await runPreflight({
  env: process.env,
  publicUrl,
  connectRedis: (url) => {
    const conn = createRedisConnection(url);
    conn.on("error", () => {});
    return conn;
  },
});

for (const result of report.results) {
  console.log(`${result.status.toUpperCase().padEnd(4)} ${result.name}: ${result.detail}`);
}
if (report.ok) {
  console.log("preflight ok");
} else {
  console.log("preflight failed; fix the FAIL items and rerun");
  process.exitCode = 1;
}
