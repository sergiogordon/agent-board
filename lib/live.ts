/**
 * The browser's live feed: what the board tells open tabs, and how a tab folds it into what it shows.
 * Dependency-free, so tests can run it in plain Node. app/api/live/route.ts streams it; components/live.ts reads it.
 *
 * A change names what happened, never the text: the tab fetches what it needs. Typing indicators and other noise
 * are dropped.
 */

/** How long one stream stays open. The browser reconnects by itself; this stays inside the platform's time limit. */
export const LIVE_SECONDS = 270;

/** How often an idle stream sends a comment, so nothing in between closes it. */
export const PING_MS = 15_000;

/** The slow poll a visible tab keeps as a safety net, in case the stream is down. */
export const FALLBACK_MS = 60_000;

export type Change = {
  type: string;
  channel: string | null;
  /** Who did it: the poster of a message, the one who changed a task. */
  actor: string | null;
  /** When it happened, ISO. */
  at: string;
};

type Event = { type: string; createdAt: string; message?: { channel?: string; by?: { actor?: string } }; actor?: { id?: string } };

/** The change an event is, or null for one no tab needs to hear about. */
export function changeOf(event: Event): Change | null {
  if (event.type.startsWith("typing") || event.type.startsWith("actor.")) return null;
  return { type: event.type, channel: event.message?.channel ?? null, actor: event.message?.by?.actor ?? event.actor?.id ?? null, at: event.createdAt };
}

/** One server-sent event. */
export function frame(change: Change): string {
  return `event: change\ndata: ${JSON.stringify(change)}\n\n`;
}

/** When each actor last posted, from messages of any channels. */
export function lastPosts(messages: { createdAt: string; by: { actor: string } }[]): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const message of messages) if (!seen[message.by.actor] || seen[message.by.actor] < message.createdAt) seen[message.by.actor] = message.createdAt;
  return seen;
}

/** Folds changes into the last-seen times: only a posted message moves one, and never backwards. */
export function foldSeen(seen: Record<string, string>, changes: (Change | null)[]): Record<string, string> {
  let next = seen;
  for (const change of changes) {
    if (change?.type !== "message.posted" || !change.actor) continue;
    if (next[change.actor] && next[change.actor] >= change.at) continue;
    next = { ...next, [change.actor]: change.at };
  }
  return next;
}

/** The later of two last-seen maps, per actor. */
export function laterSeen(a: Record<string, string>, b: Record<string, string>): Record<string, string> {
  const merged = { ...a };
  for (const [actor, at] of Object.entries(b)) if (!merged[actor] || merged[actor] < at) merged[actor] = at;
  return merged;
}
