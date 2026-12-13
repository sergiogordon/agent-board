import assert from "node:assert/strict";
import { test } from "node:test";
import { addWorker, enqueue, hashToken } from "../lib/queue.ts";
import { claimSeconds, configuredStore, memoryStore, redisStore } from "../lib/queue-store.ts";

/** A fake Upstash that speaks the two commands the store uses, with real compare-and-swap semantics. */
function fakeRedis(interfere?: () => void) {
  let value: string | null = null;
  const calls: string[] = [];
  const fetcher = async (_url: string, init?: RequestInit) => {
    const [name, ...rest] = JSON.parse(String(init?.body)) as (string | number)[];
    calls.push(String(name));
    if (name === "GET") return Response.json({ result: value });
    interfere?.();
    const [, , , expected, next] = rest as [string, number, string, string, string];
    const ok = (value === null && expected === "") || value === expected;
    if (ok) value = next;
    return Response.json({ result: ok ? 1 : 0 });
  };
  return { fetcher, calls, get: () => value, set: (next: string) => (value = next) };
}
const config = { url: "https://kv.example", token: "t" };

test("a change is saved, and a later read sees it", async () => {
  const redis = fakeRedis();
  const store = redisStore(config, redis.fetcher);
  const id = await store.update((s) => addWorker(s, { name: "pc", hash: hashToken("x"), agents: ["codex"], maxJobs: 1 }, 1));
  assert.ok(JSON.parse(redis.get()!).workers[id]);
  assert.equal(await store.update((s) => Object.keys(s.workers).length), 1);
});

test("a clash with another writer is retried on the newer document, not lost", async () => {
  let once = true;
  const redis = fakeRedis(() => {
    if (!once) return;
    once = false;
    // Another writer lands between this one's read and its swap.
    const other = JSON.parse(redis.get() ?? '{"workers":{},"jobs":{}}');
    enqueue(other, { id: "theirs", agent: "codex", thread: "t", prompt: "p", seconds: 1 }, 1);
    redis.set(JSON.stringify(other));
  });
  const store = redisStore(config, redis.fetcher, 5);
  await store.update((s) => enqueue(s, { id: "mine", agent: "codex", thread: "t", prompt: "p", seconds: 1 }, 2));
  assert.deepEqual(Object.keys(JSON.parse(redis.get()!).jobs).sort(), ["mine", "theirs"]);
});

test("a change that changes nothing isn't written", async () => {
  const redis = fakeRedis();
  const store = redisStore(config, redis.fetcher);
  await store.update((s) => addWorker(s, { name: "pc", hash: "h", agents: [], maxJobs: 1 }, 1));
  const before = redis.calls.filter((call) => call === "EVAL").length;
  await store.update((s) => Object.keys(s.workers));
  assert.equal(redis.calls.filter((call) => call === "EVAL").length, before);
});

test("it gives up, loudly, when the store never lets a change through", async () => {
  const redis = fakeRedis(() => redis.set(JSON.stringify({ workers: {}, jobs: { [String(Math.random())]: {} } })));
  await assert.rejects(redisStore(config, redis.fetcher, 3).update((s) => enqueue(s, { id: "x", agent: "codex", thread: "t", prompt: "p", seconds: 1 }, 1)), /too busy/);
});

test("a store error is an error, not an empty queue", async () => {
  const bad = async () => new Response("no", { status: 500 });
  await assert.rejects(redisStore(config, bad).update(() => 1), /500/);
});

test("the queue is off unless asked for and fully configured", () => {
  const env = { KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" };
  assert.equal(configuredStore({}), null);
  assert.equal(configuredStore(env), null);
  assert.equal(configuredStore({ WORKER_QUEUE: "on", KV_REST_API_URL: env.KV_REST_API_URL }), null);
  assert.ok(configuredStore({ ...env, WORKER_QUEUE: "on" }));
});

test("the claim wait is configurable within sane bounds", () => {
  assert.equal(claimSeconds({}), 60);
  assert.equal(claimSeconds({ WORKER_CLAIM_SECONDS: "20" }), 20);
  assert.equal(claimSeconds({ WORKER_CLAIM_SECONDS: "0" }), 60);
  assert.equal(claimSeconds({ WORKER_CLAIM_SECONDS: "99999" }), 60);
  assert.equal(claimSeconds({ WORKER_CLAIM_SECONDS: "abc" }), 60);
});

test("the memory store applies changes one after another", async () => {
  const store = memoryStore();
  await Promise.all([1, 2, 3].map((n) => store.update((s) => enqueue(s, { id: `j${n}`, agent: "codex", thread: "t", prompt: "p", seconds: 1 }, n))));
  assert.equal(Object.keys(store.state.jobs).length, 3);
});
