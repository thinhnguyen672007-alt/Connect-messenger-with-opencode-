import type { MessengerMessage } from "../types.js";

type MessageEvent = {
  sender?: { id?: unknown };
  timestamp?: unknown;
  message?: {
    mid?: unknown;
    text?: unknown;
    is_echo?: unknown;
  };
};

type PageEntry = {
  id?: unknown;
  messaging?: unknown;
};

type PagePayload = {
  object?: unknown;
  entry?: unknown;
};

export function extractMessages(payload: unknown): MessengerMessage[] {
  if (!payload || typeof payload !== "object") return [];

  const page = payload as PagePayload;
  if (page.object !== "page" || !Array.isArray(page.entry)) return [];

  const messages: MessengerMessage[] = [];

  for (const rawEntry of page.entry) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as PageEntry;
    const pageId = typeof entry.id === "string" ? entry.id : "";
    if (!Array.isArray(entry.messaging)) continue;

    for (const rawEvent of entry.messaging) {
      if (!rawEvent || typeof rawEvent !== "object") continue;
      const event = rawEvent as MessageEvent;
      const message = event.message;
      if (!message || message.is_echo === true) continue;

      const senderId = typeof event.sender?.id === "string" ? event.sender.id : "";
      const mid = typeof message.mid === "string" ? message.mid : "";
      const text = typeof message.text === "string" ? message.text : "";
      const timestamp = typeof event.timestamp === "number" ? event.timestamp : 0;

      if (!senderId || !mid || !text) continue;

      messages.push({ senderId, pageId, mid, text, timestamp });
    }
  }

  return messages;
}
