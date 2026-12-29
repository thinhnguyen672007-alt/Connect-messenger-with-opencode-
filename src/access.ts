import type { MessengerMessage } from "./types.js";

export type Access = {
  pageId?: string;
  ownerPsid?: string;
  pairingCode?: string;
};

export function authorize(message: MessengerMessage, access: Access) {
  if (!access.pageId || message.pageId !== access.pageId) return { kind: "ignore" } as const;
  // A delayed redelivery must not repeat an edit after the 24h dedupe records expire.
  const age = Date.now() - message.timestamp;
  if (!Number.isSafeInteger(message.timestamp) || age > 24 * 60 * 60 * 1000 || age < -60_000) {
    return { kind: "ignore" } as const;
  }
  const text = message.text.trim();
  if (!access.ownerPsid) {
    // Never auto-enrol the first sender. Confirm the PSID locally in .env.
    if (access.pairingCode && text === `/pair ${access.pairingCode}`) {
      return { kind: "pair" } as const;
    }
    return { kind: "ignore" } as const;
  }
  if (message.senderId !== access.ownerPsid || !/^\/code\s/.test(text)) {
    return { kind: "ignore" } as const;
  }
  return { kind: "code", text: text.slice(5).trim() } as const;
}
