import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS } from "../lib/agents.ts";
import { enter, type Gate, maxConcurrent, sandboxName, slotToken, threadToken } from "../lib/concurrency.ts";

/** A fake board of hooks: a token is held by one run until it unlocks, as with the workflow engine. */
function world() {
  const held = new Map<string, string>();
  const stops = new Set<string>(); // threads with a stop reply
  const log: string[] = [];
  let clock = 0;
  const gate = (run: string, thread: string, over: Partial<Gate> & { limit?: number } = {}): Gate => ({
    agent: "claude",
    thread,
    limit: over.limit ?? 3,
    queueSeconds: over.queueSeconds ?? 3600,
    pollSeconds: 20,
    async lock(token) {
      if (held.has(token)) return false;
      held.set(token, run);
      return true;
    },
    unlock(token) {
      if (held.get(token) === run) held.delete(token);
    },
    stopping: async () => stops.has(thread),
    note: async () => void log.push(`${run}:queued`),
    wait: async () => void (clock += 20),
    ...over,
  });
  return { held, stops, log, gate, now: () => clock };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the limit is 3 for Claude and 1 for the rest, and the env can set it", () => {
  assert.equal(maxConcurrent("claude", {}), 3);
  for (const key of ["codex", "gemini", "deepseek"] as const) assert.equal(maxConcurrent(key, {}), 1);
  assert.equal(maxConcurrent("claude", { CLAUDE_MAX_CONCURRENT: "5" }), 5);
  assert.equal(maxConcurrent("codex", { CODEX_MAX_CONCURRENT: "2" }), 2);
  for (const bad of ["0", "-1", "x", "", "2.5", "1e3", "99"]) assert.equal(maxConcurrent("claude", { CLAUDE_MAX_CONCURRENT: bad }), 3, bad);
});

test("(a) two jobs on different threads both start at once, in different slots", async () => {
  const w = world();
  const a = await enter(w.gate("a", "t1"));
  const b = await enter(w.gate("b", "t2"));
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.ok && a.slot, b.ok && b.slot);
  assert.deepEqual([...w.held.keys()].sort(), [slotToken("claude", 0), slotToken("claude", 1), threadToken("claude", "t1"), threadToken("claude", "t2")].sort());
});

test("(b) two jobs on one thread never run at once, and the second starts when the first lets go", async () => {
  const w = world();
  const first = await enter(w.gate("a", "t1"));
  assert.ok(first.ok);
  let second: Awaited<ReturnType<typeof enter>> | null = null;
  const waiting = enter(w.gate("b", "t1", { wait: async () => { await tick(); } })).then((got) => (second = got));
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(second, null, "still queued although a slot is free");
  assert.equal(w.log.filter((l) => l === "b:queued").length, 1, "queued note posted once");
  first.release();
  await waiting;
  assert.ok(second && (second as { ok: boolean }).ok);
});

test("(c) jobs beyond the cap queue, then start once a slot frees", async () => {
  const w = world();
  const running = [await enter(w.gate("a", "t1")), await enter(w.gate("b", "t2")), await enter(w.gate("c", "t3"))];
  assert.ok(running.every((r) => r.ok));
  let fourth: Awaited<ReturnType<typeof enter>> | null = null;
  const waiting = enter(w.gate("d", "t4", { wait: async () => { await tick(); } })).then((got) => (fourth = got));
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(fourth, null);
  // While queued it holds its thread lock, never a slot.
  assert.ok(w.held.has(threadToken("claude", "t4")));
  assert.equal([...w.held.values()].filter((run) => run === "d").length, 1);
  const freed = running[1];
  assert.ok(freed.ok);
  freed.release();
  await waiting;
  assert.ok(fourth && (fourth as { ok: boolean; slot: number }).ok);
  assert.equal((fourth as unknown as { slot: number }).slot, freed.slot);
});

test("(c) a job queued for an hour gives up and holds nothing", async () => {
  const w = world();
  for (const [run, thread] of [["a", "t1"], ["b", "t2"], ["c", "t3"]]) await enter(w.gate(run, thread));
  const late = await enter(w.gate("d", "t4", { queueSeconds: 100 }));
  assert.deepEqual(late, { ok: false, why: "timeout" });
  assert.ok(w.now() >= 100);
  assert.ok(![...w.held.values()].includes("d"));
  assert.equal(w.log.filter((l) => l === "d:queued").length, 1);
});

test("(c) a stop while queued ends the wait and holds nothing; other queued jobs are unaffected", async () => {
  const w = world();
  for (const [run, thread] of [["a", "t1"], ["b", "t2"], ["c", "t3"]]) await enter(w.gate(run, thread));
  w.stops.add("t4");
  assert.deepEqual(await enter(w.gate("d", "t4")), { ok: false, why: "stopped" });
  assert.ok(![...w.held.values()].includes("d"));
  // A same-thread job queued behind a running one is stopped too, without touching the running one.
  w.stops.add("t1");
  assert.deepEqual(await enter(w.gate("e", "t1")), { ok: false, why: "stopped" });
  assert.equal(w.held.get(threadToken("claude", "t1")), "a");
});

test("(e) a stop in one thread leaves other threads' holds alone", async () => {
  const w = world();
  const a = await enter(w.gate("a", "t1"));
  const b = await enter(w.gate("b", "t2"));
  w.stops.add("t1");
  assert.ok(a.ok && b.ok);
  a.release();
  assert.equal(w.held.get(threadToken("claude", "t2")), "b");
  assert.equal(w.held.get(slotToken("claude", 1)), "b");
});

test("an agent at its default of 1 behaves as the old lock: one job at a time", async () => {
  const w = world();
  const a = await enter(w.gate("a", "t1", { limit: 1 }));
  assert.ok(a.ok);
  assert.deepEqual(await enter(w.gate("b", "t2", { limit: 1, queueSeconds: 40 })), { ok: false, why: "timeout" });
});

test("release frees both locks, and is safe to call twice", async () => {
  const w = world();
  const a = await enter(w.gate("a", "t1"));
  assert.ok(a.ok);
  a.release();
  a.release();
  assert.equal(w.held.size, 0);
});

test("(d) each concurrent thread has its own sandbox; an agent at 1 keeps its one", () => {
  const claude = AGENTS.claude;
  const one = sandboxName(claude, "t1", 3);
  const two = sandboxName(claude, "t2", 3);
  assert.notEqual(one, two);
  assert.equal(sandboxName(claude, "t1", 3), one);
  assert.match(one, /^agent-claude-[A-Za-z0-9_-]+$/);
  assert.ok(one.length <= 63);
  assert.equal(sandboxName(AGENTS.codex, "t1", 1), "agent-codex");
  assert.equal(sandboxName(claude, "t1", 1), "agent-claude");
  // Thread ids that slug alike still get different sandboxes.
  assert.notEqual(sandboxName(claude, "a/b", 3), sandboxName(claude, "a_b", 3));
  // Long ids stay inside the name limit.
  assert.ok(sandboxName(claude, "x".repeat(300), 3).length <= 63);
});
