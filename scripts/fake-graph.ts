import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

const HOST = process.env.FAKE_HOST ?? "127.0.0.1";
const PORT = Number(process.env.FAKE_GRAPH_PORT ?? 4098);

type GraphRequest = {
  recipient?: { id?: string };
  messaging_type?: string;
  message?: { text?: string };
};

const requests: GraphRequest[] = [];
let seq = 1;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? HOST}`);

  if (req.method === "GET" && url.pathname === "/__requests") {
    sendJson(res, 200, requests);
    return;
  }

  if (req.method === "POST" && url.pathname === "/me/messages") {
    let body: GraphRequest;
    try {
      body = JSON.parse(await readBody(req)) as GraphRequest;
    } catch {
      sendJson(res, 400, { error: { message: "Invalid JSON" } });
      return;
    }

    if ((req.headers.authorization?.slice(7) ?? null) === "BADTOKEN") {
      sendJson(res, 400, {
        error: {
          message: "Invalid OAuth access token.",
          type: "OAuthException",
          code: 190,
        },
      });
      return;
    }

    if (body.recipient?.id === "user.unavailable") {
      sendJson(res, 400, {
        error: {
          message: "Person unavailable",
          type: "OAuthException",
          code: 551,
        },
      });
      return;
    }

    if (!body.message?.text || Array.from(body.message.text).length > 2000) {
      sendJson(res, 400, {
        error: {
          message: "Length of param message[text] must be less than or equal to 2000",
          type: "OAuthException",
          code: 100,
        },
      });
      return;
    }

    requests.push(body);
    sendJson(res, 200, {
      recipient_id: body.recipient?.id,
      message_id: `m_fake_${seq++}`,
    });
    return;
  }

  sendJson(res, 404, { error: "not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`fake graph listening on http://${HOST}:${PORT}`);
});
