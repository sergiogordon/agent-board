/**
 * Where the worker queue's state is kept, and how a change to it is made atomically. Plain Node, so tests run it.
 *
 * The whole queue is one small JSON document. A change reads it, applies a function from `lib/queue.ts`, and writes it back
 * only if nobody else changed it meanwhile (compare-and-swap), retrying on a clash. That one rule makes every queue
 * operation atomic without a database that has transactions.
 */
import { CLAIM_SECONDS, emptyState, type State } from "./queue.ts";

export type QueueStore = {
  /** Applies `change` to the state atomically and returns what it returned. `change` may run more than once, so it must only touch the state it is given. */
  update<T>(change: (state: State) => T): Promise<T>;
};

/** For tests and local development. A single process, so a change is atomic by itself. */
export function memoryStore(state: State = emptyState()): QueueStore & { state: State } {
  return {
    state,
    async update(change) {
      return change(state);
    },
  };
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const SWAP = `local c = redis.call('GET', KEYS[1])
if (c == false and ARGV[1] == '') or c == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2]) return 1 end
return 0`;

const KEY = "agent-board:worker-queue";

async function command(config: { url: string; token: string }, fetcher: Fetch, args: (string | number)[]): Promise<unknown> {
  const response = await fetcher(config.url, { method: "POST", headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" }, body: JSON.stringify(args) });
  if (!response.ok) throw new Error(`The queue store answered ${response.status}`);
  const body = (await response.json()) as { result?: unknown; error?: string };
  if (body.error) throw new Error("The queue store refused a command");
  return body.result;
}

/** Upstash Redis, which is what Vercel's KV integration provides, over its REST address. */
export function redisStore(config: { url: string; token: string }, fetcher: Fetch = fetch, tries = 8): QueueStore {
  return {
    async update(change) {
      for (let attempt = 0; attempt < tries; attempt += 1) {
        const before = (await command(config, fetcher, ["GET", KEY])) as string | null;
        const state: State = before ? JSON.parse(before) : emptyState();
        const result = change(state);
        const after = JSON.stringify(state);
        if (before && after === before) return result;
        if ((await command(config, fetcher, ["EVAL", SWAP, 1, KEY, before ?? "", after])) === 1) return result;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 40 * (attempt + 1)));
      }
      throw new Error("The queue store was too busy to take a change");
    },
  };
}

type Env = Record<string, string | undefined>;

/** The queue's store, or null when the queue is off: `WORKER_QUEUE=on` and the KV store's address and token are all needed. */
export function configuredStore(env: Env, fetcher?: Fetch): QueueStore | null {
  const url = env.KV_REST_API_URL?.trim();
  const token = env.KV_REST_API_TOKEN?.trim();
  if (env.WORKER_QUEUE !== "on" || !url || !token) return null;
  return redisStore({ url, token }, fetcher);
}

/** How long a job waits for a worker before it runs on Sandbox: `WORKER_CLAIM_SECONDS`, 5 to 300, 60 when unset or unreadable. */
export function claimSeconds(env: Env): number {
  const value = Number(env.WORKER_CLAIM_SECONDS);
  return Number.isInteger(value) && value >= 5 && value <= 300 ? value : CLAIM_SECONDS;
}
