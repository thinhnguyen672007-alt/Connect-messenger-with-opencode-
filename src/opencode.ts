export type ReplyResult = {
  replyText: string;
  sessionId: string;
  finish: string;
  tokens: number;
  latencyMs: number;
};

type MessageResponse = {
  info?: {
    finish?: string;
    error?: unknown;
    tokens?: { total?: number };
  };
  parts?: Array<{ type: string; text?: string }>;
};

// These session rules restrict the build agent. Use a separate checkout without secrets.
const permission = [
  ...["bash", "external_directory", "task", "webfetch", "websearch", "question", "skill"].map(
    (permission) => ({ permission, pattern: "*", action: "deny" }),
  ),
  ...["read", "edit"].flatMap((permission) =>
    ["*.env", "*.env.*", "*.pem", "*.key", "*.git/*", "*.opencode/*", "*opencode.json*"].map(
      (pattern) => ({ permission, pattern, action: "deny" }),
    ),
  ),
];

type ClientOptions = { timeoutMs?: number; password?: string; fetchImpl?: typeof fetch };

export class OpenCodeClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  private readonly authorization?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, { timeoutMs = 60000, password, fetchImpl = fetch }: ClientOptions = {}) {
    this.fetchImpl = fetchImpl;
    if (password) this.authorization = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  async healthy(timeoutMs = 3000): Promise<boolean> {
    try {
      const res = await this.request("/global/health", { method: "GET" }, timeoutMs);
      const data = await res.json() as { healthy?: boolean; version?: string };
      return res.ok && data.healthy === true && data.version?.startsWith("1.") === true;
    } catch {
      return false;
    }
  }

  async createSession(): Promise<string> {
    const res = await this.request("/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permission }),
    });
    if (res.status !== 200) throw new Error(`create session failed: HTTP ${res.status}`);
    const data = (await res.json()) as { id?: string };
    if (!data.id) throw new Error("create session failed: missing id");
    return data.id;
  }

  async sendMessage(
    sessionId: string,
    text: string,
  ): Promise<{ text: string; finish: string; tokens: number }> {
    const res = await this.request(`/session/${sessionId}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: [{ type: "text", text }], agent: "build" }),
    });
    if (res.status !== 200) throw new Error(`send message failed: HTTP ${res.status}`);
    const data = (await res.json()) as MessageResponse;
    const info = data.info ?? {};
    if (info.error) throw new Error("send message failed: agent error");
    if (info.finish !== "stop") {
      throw new Error(`send message failed: finish ${info.finish ?? "missing"}`);
    }
    const reply = (data.parts ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("");
    if (!reply) throw new Error("send message failed: empty reply");
    return { text: reply, finish: info.finish, tokens: info.tokens?.total ?? 0 };
  }

  async deleteSession(id: string): Promise<void> {
    try {
      const res = await this.request(`/session/${id}`, { method: "DELETE" }, Math.min(3000, this.timeoutMs));
      await res.body?.cancel();
    } catch {
      return;
    }
  }

  async generateReply(text: string): Promise<ReplyResult> {
    const started = Date.now();
    const sessionId = await this.createSession();
    try {
      const { text: replyText, finish, tokens } = await this.sendMessage(sessionId, text);
      return { replyText, sessionId, finish, tokens, latencyMs: Date.now() - started };
    } finally {
      await this.deleteSession(sessionId);
    }
  }

  private request(path: string, init: RequestInit, timeoutMs = this.timeoutMs): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.authorization) headers.set("Authorization", this.authorization);
    // Keep the timeout active while res.json() reads the response body.
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
  }
}
