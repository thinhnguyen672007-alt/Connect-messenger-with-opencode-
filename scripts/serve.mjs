import { readFileSync, realpathSync, existsSync } from "node:fs";
import { parseEnv } from "node:util";
import { spawn } from "node:child_process";
import { join, sep } from "node:path";

const env = parseEnv(readFileSync(".env", "utf8"));
const password = process.env.OPENCODE_SERVER_PASSWORD || env.OPENCODE_SERVER_PASSWORD;
const url = new URL(process.env.OPENCODE_URL || env.OPENCODE_URL);
if (!password || url.origin !== `http://127.0.0.1:${url.port}` || !url.port || url.pathname !== "/") {
  throw new Error("Cần OPENCODE_SERVER_PASSWORD và OPENCODE_URL dạng http://127.0.0.1:4096");
}
if (!process.argv[2]) throw new Error('Dùng npm run opencode -- "/đường/dẫn/tới/repo"');
const cwd = realpathSync(process.argv[2]);
const bot = realpathSync(".");
if (cwd === bot || cwd.startsWith(bot + sep) || bot.startsWith(cwd + sep) || !existsSync(join(cwd, ".git"))) {
  throw new Error("Hãy chọn thư mục gốc của một repo Git riêng, tách khỏi thư mục bot.");
}
console.log(`Dự án mà OpenCode được yêu cầu sửa: ${cwd}`);
// Load only the OpenCode password from the bot's .env. Do not pass Meta secrets.
const childEnv = { ...process.env, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: password };
for (const key of ["APP_SECRET", "VERIFY_TOKEN", "PAGE_ACCESS_TOKEN", "PAIRING_CODE", "REDIS_URL"]) delete childEnv[key];
const child = spawn("opencode", ["serve", "--pure", "--hostname", "127.0.0.1", "--port", url.port],
  { cwd, env: childEnv, stdio: "inherit" });
child.on("error", () => { console.error("Không chạy được opencode. Kiểm tra opencode --version."); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
