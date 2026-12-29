import { createServer } from "node:http";
import type { ServerResponse } from "node:http";

const HOST = process.env.FAKE_HOST ?? "127.0.0.1";
const PORT = Number(process.env.FAKE_OPENCODE_PORT ?? 4097);
const REPLY_DELAY_MS = 500;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer((req, res) => {
  const url = req.url ?? "";

  if (req.method === "GET" && url === "/global/health") {
    sendJson(res, 200, { healthy: true, version: "1.19.0" });
    return;
  }
  if (req.method === "POST" && url === "/session") {
    sendJson(res, 200, { id: "ses_fake" });
    return;
  }

  if (req.method === "POST" && /^\/session\/[^/]+\/message$/.test(url)) {
    setTimeout(() => {
      sendJson(res, 200, {
        info: { finish: "stop", tokens: { total: 7 } },
        parts: [
          { type: "step-start" },
          { type: "reasoning", text: "fake reasoning" },
          { type: "text", text: "fake " },
          { type: "text", text: "reply" },
          { type: "step-finish" },
        ],
      });
    }, REPLY_DELAY_MS);
    return;
  }

  if (req.method === "DELETE" && /^\/session\/[^/]+$/.test(url)) {
    sendJson(res, 200, {});
    return;
  }

  sendJson(res, 404, { error: "not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`fake opencode listening on http://${HOST}:${PORT}`);
});
