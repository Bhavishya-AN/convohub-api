import { env } from "../config/env.js";

interface PublishPayload {
  channel: string;
  data: unknown;
}

export async function centrifugoPublish(payload: PublishPayload): Promise<void> {
  const res = await fetch(`${env.CENTRIFUGO_URL}/api/publish`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": env.CENTRIFUGO_API_KEY,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`Centrifugo publish failed: ${res.status} ${await res.text()}`);
  }
}

export function conversationChannel(conversationId: string): string {
  return `conversation:${conversationId}`;
}

export function userChannel(externalUserId: string): string {
  return `user:${externalUserId}`;
}
