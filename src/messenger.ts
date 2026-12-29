const CHUNK_LIMIT = 1900;

export function splitMessageText(text: string): string[] {
  const codePoints = Array.from(text);
  const chunks: string[] = [];
  let start = 0;

  while (codePoints.length - start > CHUNK_LIMIT) {
    const window = codePoints.slice(start, start + CHUNK_LIMIT);
    let split = window.lastIndexOf("\n");
    if (split <= 0) split = window.lastIndexOf(" ");
    if (split <= 0) split = CHUNK_LIMIT;
    const chunk = window.slice(0, split).join("").trim();
    if (chunk) chunks.push(chunk);
    start += split;
  }

  const tail = codePoints.slice(start).join("").trim();
  if (tail) chunks.push(tail);
  return chunks;
}

export type MessengerErrorBucket = "retryable" | "permanent" | "fatal";

export class MessengerError extends Error {
  readonly bucket: MessengerErrorBucket;
  readonly lastError: string;
  readonly graphCode?: number;

  constructor(bucket: MessengerErrorBucket, lastError: string, graphCode?: number) {
    super(lastError);
    this.name = "MessengerError";
    this.bucket = bucket;
    this.lastError = lastError;
    this.graphCode = graphCode;
  }
}

function classifyGraphError(code: number, subcode: number): MessengerErrorBucket {
  if (code === 190) return "fatal";
  if (code === 551) return "permanent";
  if (code === 100 && subcode === 2018001) return "permanent";
  if (code === 10 && subcode === 2018278) return "permanent";
  if (code === 10 || code === 100 || code === 200) return "permanent";
  return "retryable";
}

export class MessengerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly ownerPsid?: string;
  private readonly secrets: string[];

  constructor(
    baseUrl: string,
    token: string,
    { timeoutMs = 15000, ownerPsid, secrets = [] }: { timeoutMs?: number; ownerPsid?: string; secrets?: string[] } = {},
  ) {
    this.secrets = secrets;
    this.ownerPsid = ownerPsid;
    this.baseUrl = baseUrl;
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  async sendText(
    recipientId: string,
    text: string,
  ): Promise<{ messageIds: string[]; chunks: number }> {
    if (this.ownerPsid && recipientId !== this.ownerPsid) {
      throw new MessengerError("permanent", "recipient is not the configured owner");
    }
    if (this.secrets.some((secret) => secret && text.includes(secret))) {
      throw new MessengerError("permanent", "blocked: reply contained a credential");
    }
    const chunks = splitMessageText(text);
    if (chunks.length === 0) {
      throw new MessengerError("permanent", "unknown: empty message text");
    }
    const messageIds: string[] = [];
    for (const chunk of chunks) {
      messageIds.push(await this.sendChunk(recipientId, chunk));
    }
    return { messageIds, chunks: chunks.length };
  }

  private async sendChunk(recipientId: string, chunk: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    let body: unknown;
    try {
      try {
        res = await fetch(
          `${this.baseUrl}/me/messages`,
          {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
            body: JSON.stringify({
              recipient: { id: recipientId },
              messaging_type: "RESPONSE",
              message: { text: chunk },
            }),
            signal: controller.signal,
          },
        );
      } catch (err) {
        throw this.networkError(err);
      }

      try {
        body = await res.json();
      } catch (err) {
        if (controller.signal.aborted) throw this.networkError(err);
        body = undefined;
      }
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 200) {
      const messageId = (body as { message_id?: unknown } | undefined)?.message_id;
      if (typeof messageId === "string" && messageId) return messageId;
      throw new MessengerError("retryable", "unknown: 200 without message_id");
    }

    throw this.classify(res.status, body);
  }

  private networkError(err: unknown): MessengerError {
    const message = err instanceof Error ? err.message : String(err);
    return new MessengerError("retryable", this.scrub(`network: ${message}`));
  }

  private classify(status: number, body: unknown): MessengerError {
    if (status >= 500) {
      return new MessengerError("retryable", `unknown: HTTP ${status}`);
    }
    const error = (body as { error?: unknown } | undefined)?.error;
    if (error && typeof error === "object") {
      const e = error as { message?: unknown; code?: unknown; error_subcode?: unknown };
      if (typeof e.code === "number") {
        const code = e.code;
        const subcode = typeof e.error_subcode === "number" ? e.error_subcode : 0;
        const message = typeof e.message === "string" ? e.message : "";
        return new MessengerError(
          classifyGraphError(code, subcode),
          this.scrub(`graph:${code}/${subcode}: ${message}`),
          code,
        );
      }
    }
    return new MessengerError("retryable", `unknown: HTTP ${status}`);
  }

  private scrub(text: string): string {
    if (!this.token) return text;
    return text.split(this.token).join("[redacted]");
  }
}
