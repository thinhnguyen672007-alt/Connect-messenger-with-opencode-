import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const template = readFileSync(".env.example", "utf8");
const config = template.replace(/^(VERIFY_TOKEN|OPENCODE_SERVER_PASSWORD|PAIRING_CODE)=$/gm,
  (_, key) => `${key}=${randomBytes(key === "PAIRING_CODE" ? 8 : 32).toString("hex")}`);
try {
  writeFileSync(".env", config, { flag: "wx", mode: 0o600 });
  console.log("Đã tạo .env. Điền META_APP_ID, APP_SECRET, PAGE_ID và PAGE_ACCESS_TOKEN.");
} catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Giữ nguyên .env hiện có. Đối chiếu với .env.example nếu bạn nâng cấp.");
}
