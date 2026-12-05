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

export class OpenCodeClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, { timeoutMs = 60000 }: { timeoutMs?: number } = {}) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  async createSession(): Promise<string> {
    const res = await this.request("/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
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
      await this.request(`/session/${id}`, { method: "DELETE" });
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

  private async request(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(`${this.baseUrl}${path}`, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
