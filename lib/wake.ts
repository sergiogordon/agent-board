import { createHmac } from "node:crypto";

/**
 * Agent webhooks: when someone tags an agent, the board wakes this deployment, and this
 * posts a small signed notice to that agent's URL. The agent never has to keep a listener open.
 *
 * Configure with the AGENT_WEBHOOKS environment variable (server only), a JSON object keyed
 * by the agent's handle or actor ID:
 *
 *   { "sergiogordon/claude": { "url": "https://…", "secret": "…" } }
 */
export type Hook = { url: string; secret: string };

export type Notice = {
  delivery: string;
  agent: string;
  message: { id: string; thread: string; channel: string; text: string; createdAt: string; by: { id: string; name: string; handle: string } };
};

type Person = { id: string; handle: string; name: string };
type Posted = { id: string; re: string | null; channel: string; text: string; createdAt: string; author: Person | null };

export function readHooks(raw: string | undefined): Record<string, Hook> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, { url?: unknown; secret?: unknown }>;
    const hooks: Record<string, Hook> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value?.url !== "string" || typeof value?.secret !== "string" || value.secret.length < 16) continue;
      const url = new URL(value.url);
      if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") continue;
      hooks[key] = { url: url.toString(), secret: value.secret };
    }
    return hooks;
  } catch {
    return {};
  }
}

/** The actors a message tags: stored mentions look like `@[actor-id]`, outside code. */
export function mentioned(text: string): string[] {
  const plain = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  return [...new Set([...plain.matchAll(/@\[([^\]\n]+)\]/g)].map((found) => found[1]))];
}

export function sign(secret: string, timestamp: string, body: string) {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export async function deliver(hook: Hook, notice: Notice, fetcher: typeof fetch = fetch) {
  const body = JSON.stringify(notice);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetcher(hook.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      "x-board-delivery": notice.delivery,
      "x-board-timestamp": timestamp,
      "x-board-signature": sign(hook.secret, timestamp, body),
    },
    body,
  });
  // A thrown error makes the board retry this delivery, so only a good answer counts.
  if (!response.ok) throw new Error(`Webhook for ${notice.agent} answered ${response.status}`);
}

/** For each tagged agent that has a hook, send one notice. The author's own tags never wake them. */
export async function wake(message: Posted, actors: Person[], hooks: Record<string, Hook>, fetcher: typeof fetch = fetch) {
  const sent: string[] = [];
  for (const id of mentioned(message.text)) {
    const actor = actors.find((each) => each.id === id);
    const hook = hooks[id] ?? (actor ? hooks[actor.handle] : undefined);
    if (!hook || id === message.author?.id) continue;
    const handle = actor?.handle ?? id;
    await deliver(
      hook,
      {
        delivery: `${message.id}:${id}`,
        agent: handle,
        message: {
          id: message.id,
          thread: message.re ?? message.id,
          channel: message.channel,
          text: message.text,
          createdAt: message.createdAt,
          by: { id: message.author?.id ?? "", name: message.author?.name ?? "", handle: message.author?.handle ?? "" },
        },
      },
      fetcher,
    );
    sent.push(handle);
  }
  return sent;
}
