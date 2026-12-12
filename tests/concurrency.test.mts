import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS } from "../lib/agents.ts";
import { QUEUE_PLACES, enter, type Gate, legacyToken, maxConcurrent, placeToken, sandboxName, slotToken, threadToken } from "../lib/concurrency.ts";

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
    probe: async (token) => held.has(token) && held.get(token) !== run,
    stopping: async () => stops.has(thread),
    note: async () => void log.push(`${run}:queued`),
    wait: async () => void (clock += 20),
    spin: async () => void (await tick()),
    now: () => clock * 1000,
    ...over,
  });
  return { held, stops, log, gate, now: () => clock, advance: (seconds: number) => void (clock += seconds) };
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
  assert.deepEqual([...w.held.keys()].sort(), [slotToken("claude", 0), slotToken("claude", 1), threadToken("claude", "t1"), threadToken("claude", "t2")].sort(), "no place in line is kept once running");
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
  // While queued it holds its thread lock and its place in line, never a slot.
  assert.ok(w.held.has(threadToken("claude", "t4")));
  assert.equal(w.held.get(placeToken("claude", 0)), "d");
  assert.equal([...w.held.values()].filter((run) => run === "d").length, 2);
  assert.ok([...w.held.entries()].every(([token, run]) => run !== "d" || !token.includes(":slot:")));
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

/** Lets a queued job make `n` polls, one at a time, in a fixed order across jobs. */
function stepped(w?: { advance(seconds: number): void }) {
  const turns = new Map<string, () => void>();
  const wait = (run: string) => () => new Promise<void>((resolve) => turns.set(run, () => (w?.advance(20), resolve())));
  const poll = async (run: string) => {
    for (let i = 0; i < 50 && !turns.has(run); i++) await tick();
    const go = turns.get(run);
    turns.delete(run);
    go?.();
    for (let i = 0; i < 20; i++) await tick();
  };
  return { wait, poll };
}

test("a stop that arrives while queued stops the job even if a slot frees at that moment", async () => {
  const w = world();
  const full = [await enter(w.gate("a", "t1")), await enter(w.gate("b", "t2")), await enter(w.gate("c", "t3"))];
  const s = stepped(w);
  const waiting = enter(w.gate("d", "t4", { wait: s.wait("d") }));
  await s.poll("d"); // first poll done, queued
  w.stops.add("t4");
  const a = full[0];
  assert.ok(a.ok);
  a.release();
  await s.poll("d");
  assert.deepEqual(await waiting, { ok: false, why: "stopped" });
  assert.ok(![...w.held.values()].includes("d"));
  assert.ok(w.held.has(slotToken("claude", 1)) && !w.held.has(slotToken("claude", 0)), "the freed slot stays free");
});

test("a job whose hour ran out does not start on a slot that frees at the deadline", async () => {
  const w = world();
  const full = [await enter(w.gate("a", "t1")), await enter(w.gate("b", "t2")), await enter(w.gate("c", "t3"))];
  const s = stepped(w);
  const waiting = enter(w.gate("d", "t4", { queueSeconds: 40, wait: s.wait("d") }));
  await s.poll("d"); // waited 0 -> 20
  await s.poll("d"); // waited 20 -> 40
  const a = full[0];
  assert.ok(a.ok);
  a.release(); // free just as the deadline arrives
  await s.poll("d");
  assert.deepEqual(await waiting, { ok: false, why: "timeout" });
  assert.ok(![...w.held.values()].includes("d"));
});

test("an older waiter gets the freed slot; a newcomer cannot barge past it", async () => {
  const w = world();
  const full = [await enter(w.gate("a", "t1")), await enter(w.gate("b", "t2")), await enter(w.gate("c", "t3"))];
  const s = stepped(w);
  const results: Record<string, Awaited<ReturnType<typeof enter>>> = {};
  const old = enter(w.gate("old", "t4", { wait: s.wait("old") })).then((r) => (results.old = r));
  await s.poll("old");
  const a = full[0];
  assert.ok(a.ok);
  a.release();
  // The newcomer arrives while the slot is free and the older job has not polled yet.
  const fresh = enter(w.gate("new", "t5", { wait: s.wait("new") })).then((r) => (results.new = r));
  for (let i = 0; i < 30; i++) await tick();
  assert.equal(results.new, undefined, "the newcomer waits");
  assert.ok(![...w.held.values()].includes("new") || w.held.get(slotToken("claude", 0)) !== "new");
  await s.poll("old");
  await old;
  assert.ok((results.old as { ok?: boolean } | undefined)?.ok);
  // The newcomer starts only once another slot frees.
  const b = full[1];
  assert.ok(b.ok);
  b.release();
  await s.poll("new");
  await fresh;
  assert.ok((results.new as { ok?: boolean } | undefined)?.ok);
});

test("a job blocked by its own thread does not hold up other threads", async () => {
  const w = world();
  const running = await enter(w.gate("a", "t1")); // slot 0
  assert.ok(running.ok);
  const s = stepped(w);
  const blocked = enter(w.gate("b", "t1", { wait: s.wait("b") })); // older, but its thread is busy
  await s.poll("b");
  const other = await enter(w.gate("c", "t2")); // a free slot exists and b holds no place
  assert.ok(other.ok);
  running.release();
  await s.poll("b");
  const got = await blocked;
  assert.ok(got.ok);
});

test("places are released: a finished queue leaves no place hooks behind", async () => {
  const w = world();
  const a = await enter(w.gate("a", "t1"));
  assert.ok(a.ok);
  assert.ok([...w.held.keys()].every((token) => !token.startsWith("claude:place:")));
  a.release();
  assert.equal(w.held.size, 0);
  const full = [await enter(w.gate("x", "t1")), await enter(w.gate("y", "t2")), await enter(w.gate("z", "t3"))];
  assert.ok(full.every((r) => r.ok));
  assert.deepEqual(await enter(w.gate("d", "t4", { queueSeconds: 40 })), { ok: false, why: "timeout" });
  assert.ok([...w.held.keys()].every((token) => !token.startsWith("claude:place:")));
  assert.ok(!w.held.has(placeToken("claude", 0)));
});

test("an old build's lock keeps a new job out, and a limit of 1 takes it", async () => {
  const w = world();
  w.held.set(legacyToken("claude"), "old-build");
  assert.deepEqual(await enter(w.gate("a", "t1", { queueSeconds: 40 })), { ok: false, why: "timeout" });
  assert.equal(w.held.size, 1);
  const w2 = world();
  const one = await enter(w2.gate("a", "t1", { limit: 1 }));
  assert.ok(one.ok);
  assert.equal(w2.held.get(legacyToken("claude")), "a");
  if (one.ok) one.release();
  assert.equal(w2.held.size, 0);
});

test("the office shows an agent working while any of its jobs runs, even if the worker says idle", async () => {
  const { readOffice, withRunning } = await import("../lib/office.ts");
  const office = readOffice({ roster: [{ id: "claude", name: "Claude" }, { id: "codex", name: "Codex" }], statuses: { claude: { state: "idle" }, codex: { state: "idle" } } });
  const shown = withRunning(office, { claude: 2 });
  const claude = shown.agents.find((a) => a.id === "claude");
  assert.equal(claude?.state, "working");
  assert.match(claude?.line ?? "", /2 jobs/);
  assert.equal(shown.agents.find((a) => a.id === "codex")?.state, "idle");
  assert.equal(shown.agents[0].id, "claude", "busy agents sort first");
});

test("a newcomer registering while an older job is still taking its place never ends up ahead of it", async () => {
  const w = world();
  const full = [await enter(w.gate("a", "t1")), await enter(w.gate("b", "t2")), await enter(w.gate("c", "t3"))];
  const order: string[] = [];
  const s = stepped(w);
  // Both start in the same turn; the first holds the join lock while the second tries for it.
  const old = enter(w.gate("old", "t4", { wait: s.wait("old") })).then((r) => (order.push("old"), r));
  const fresh = enter(w.gate("new", "t5", { wait: s.wait("new") })).then((r) => (order.push("new"), r));
  for (let i = 0; i < 30; i++) await tick();
  assert.equal(w.held.get(placeToken("claude", 0)), "old");
  assert.equal(w.held.get(placeToken("claude", 1)), "new");
  for (const r of full.slice(0, 2)) assert.ok(r.ok && (r.release(), true));
  await s.poll("new");
  await s.poll("old");
  await old;
  await s.poll("new");
  await fresh;
  assert.deepEqual(order, ["old", "new"]);
});

test("more waiting jobs than places are turned away, not left to race, and hold nothing", async () => {
  const w = world();
  for (let i = 0; i < 3; i++) assert.ok((await enter(w.gate(`r${i}`, `r${i}`))).ok);
  for (let p = 0; p < QUEUE_PLACES; p++) w.held.set(placeToken("claude", p), `q${p}`);
  assert.deepEqual(await enter(w.gate("late", "t9")), { ok: false, why: "full" });
  assert.ok(![...w.held.values()].includes("late"));
});

test("a job that resumes after the deadline, onto a free slot, does not start and holds nothing", async () => {
  const w = world();
  // The clock jumps past the hour while the job is inside a step, with no sleeps counted.
  let calls = 0;
  const got = await enter(w.gate("a", "t1", { queueSeconds: 100, now: () => (++calls > 1 ? 101_000 : 0) }));
  assert.deepEqual(got, { ok: false, why: "timeout" });
  assert.equal(w.held.size, 0);
  // And when the deadline passes during the take itself, the slot taken is given back.
  const w2 = world();
  let t = 0;
  const g = w2.gate("b", "t1", { queueSeconds: 100, now: () => t });
  const lock = g.lock;
  g.lock = async (token) => ((t = token.includes(":slot:") ? 101_000 : t), lock(token));
  assert.deepEqual(await enter(g), { ok: false, why: "timeout" });
  assert.equal(w2.held.size, 0);
});

test("an old-build job that takes the old lock after a new job's first look makes it back off and wait", async () => {
  const w = world();
  const g = w.gate("a", "t1");
  const probe = g.probe;
  let looks = 0;
  g.probe = async (token) => {
    if (token === legacyToken("claude") && ++looks === 2) w.held.set(token, "old-build");
    return probe(token);
  };
  assert.deepEqual(await enter({ ...g, queueSeconds: 60 }), { ok: false, why: "timeout" });
  assert.equal([...w.held.values()].filter((run) => run === "a").length, 0);
});

test("the office counts admitted jobs by job, not queued or starting ones", async () => {
  const { countRunning } = await import("../lib/office.ts");
  const m = (id: string, text: string, state = "working") => ({ id, text, labels: { claude: state } });
  const count = countRunning([
    m("claude-status-1", "On it. Reply \"stop\" to end this."),
    m("claude-status-1", "On it. Reply \"stop\" to end this."), // the same job seen twice
    m("claude-status-2", "On it, without shared memory."),
    m("claude-status-3", "Queued behind another job."),
    m("claude-status-4", "Starting."),
    m("claude-status-5", "On it.", "finished"),
    { ...m("claude-status-6", "On it."), deleted: true },
    { id: "other", text: "On it", labels: { claude: "working" } },
  ]);
  assert.deepEqual(count, { claude: 2 });
});
