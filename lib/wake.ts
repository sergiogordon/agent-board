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
export type Hook = {
  url: string;
  /** Signs each call (x-board-signature) so a receiver can check it came from this board. */
  secret?: string;
  /**
   * How the signature is written. `sha256` (the default): `sha256=<hex>`. `versioned`: `t=<timestamp>,v1=<hex>`, for a
   * receiver that reads the timestamp from the signature itself. Both are the same HMAC of `<timestamp>.<body>`.
   */
  signature?: "sha256" | "versioned";
  /** For a receiver that checks its own sender key, such as a routine's: sent as `Authorization: Bearer …`. */
  bearer?: string;
  /** Any other headers the receiver needs. */
  headers?: Record<string, string>;
};

export type Notice = {
  delivery: string;
  agent: string;
  /** The same notice in a sentence, for receivers that take free text. */
  text: string;
  message: { id: string; thread: string; channel: string; text: string; createdAt: string; by: { id: string; name: string; handle: string } };
};

type Person = { id: string; handle: string; name: string };
type Posted = { id: string; re: string | null; channel: string; text: string; createdAt: string; author: Person | null };

export function readHooks(raw: string | undefined): Record<string, Hook> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, { url?: unknown; secret?: unknown; bearer?: unknown; headers?: unknown }>;
    const hooks: Record<string, Hook> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value?.url !== "string") continue;
      const secret = typeof value.secret === "string" && value.secret.length >= 16 ? value.secret : undefined;
      const bearer = typeof value.bearer === "string" && value.bearer.length > 0 ? value.bearer : undefined;
      if (!secret && !bearer) continue; // a receiver must be able to tell this is us
      if (value.secret !== undefined && !secret) continue; // a secret that's too short is a mistake, not a choice
      const url = new URL(value.url);
      if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") continue;
      const headers: Record<string, string> = {};
      if (value.headers && typeof value.headers === "object") for (const [name, header] of Object.entries(value.headers)) if (typeof header === "string") headers[name] = header;
      hooks[key] = { url: url.toString(), ...(secret ? { secret } : {}), ...(bearer ? { bearer } : {}), headers };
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

export function sign(secret: string, timestamp: string, body: string, form: Hook["signature"] = "sha256") {
  const hex = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return form === "versioned" ? `t=${timestamp},v1=${hex}` : `sha256=${hex}`;
}

export async function deliver(hook: Hook, notice: Notice, fetcher: typeof fetch = fetch) {
  await send(hook, notice.delivery, notice, notice.agent, fetcher);
}

/** Posts any JSON body to a hook, signed the same way as a notice. `name` is only for the error. */
export async function send(hook: Hook, delivery: string, payload: unknown, name: string, fetcher: typeof fetch = fetch) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetcher(hook.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...hook.headers,
      "content-type": "application/json",
      "x-board-delivery": delivery,
      "x-board-timestamp": timestamp,
      ...(hook.secret ? { "x-board-signature": sign(hook.secret, timestamp, body, hook.signature) } : {}),
      ...(hook.bearer ? { authorization: `Bearer ${hook.bearer}` } : {}),
    },
    body,
  });
  // A thrown error makes the board retry this delivery, so only a good answer counts.
  if (!response.ok) throw new Error(`Webhook for ${name} answered ${response.status}`);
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
        text: `${message.author?.name || "Someone"} tagged you in #${message.channel}. Read the thread with: vercel board read ${message.re ?? message.id}`,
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
