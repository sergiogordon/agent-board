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

/**
 * Sent once the board's own feed is open and following (and again each time it resumes): the moment after which no
 * change can be missed. The tab refreshes on it, not on its own connection opening, so a change between its first
 * snapshot and the feed starting can't fall in a gap.
 */
export function readyFrame(): string {
  return "event: ready\ndata: {}\n\n";
}

/** Sent when the board's feed is down and backing off: the tab catches up on a timer, hidden or not, until `ready`. */
export function retryingFrame(): string {
  return "event: retrying\ndata: {}\n\n";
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

/** How many channels the last-seen read looks at at once. */
export const SEEN_PARALLEL = 8;

/** Maps `items` with at most `limit` calls running at once, keeping the order of the results. */
export async function mapLimit<T, R>(items: T[], limit: number, call: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await call(items[at]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** A stream that ended after a full run of this many ms was ended on purpose (the time limit), not by a fault. */
export const HEALTHY_MS = 10_000;

/**
 * How long before the browser connects again. After a planned end (the stream ran its time) a short random wait, so
 * tabs the server closed together don't return together. After errors, exponential from 1s and capped at 30s, with
 * jitter, so a board that is down isn't hammered. `random` is 0 to 1.
 */
export function reconnectDelay(failures: number, random: number): number {
  if (failures <= 0) return Math.round(random * 2000);
  const base = Math.min(30_000, 1000 * 2 ** (failures - 1));
  return Math.round(base / 2 + (random * base) / 2);
}
