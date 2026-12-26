import { Worker } from "../worker/src/loop.mts";
import type { Registered } from "../worker/src/api.mts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { anyEligible, enqueue, requestStop } from "../lib/queue.ts";
import { memoryStore } from "../lib/queue-store.ts";
import { createWorker, handleWorker, removeWorkerById, setWorkerDisabled, workersView, type Deps } from "../lib/worker-api.ts";

function setup() {
  const store = memoryStore();
  const posts: { job: string; text: string }[] = [];
  const mints: string[] = [];
  let n = 0;
  let now = 1_000_000_000_000;
  const deps: Deps = {
    store,
    now: () => now,
    id: () => `claim-${++n}`,
    readToken: async (repo) => (mints.push(repo), "ghs_readonlytoken0123456789abcdef"),
    post: async (job, text) => void posts.push({ job: job.id, text }),
    sleep: async (ms) => void (now += ms),
  };
  return { store, deps, posts, mints, tick: (ms: number) => (now += ms), now: () => now };
}
const call = (deps: Deps, op: string, token: string | null, body: unknown = {}, job?: string) => handleWorker(deps, { op, token, body, job });
const queue = (s: ReturnType<typeof setup>, id = "j1", over: Record<string, unknown> = {}) =>
  s.store.update((state) => enqueue(state, { id, agent: "codex", thread: "t", prompt: "the prompt", seconds: 1800, statusLine: "status-1", ...over }, s.now()));

async function worker(s: ReturnType<typeof setup>, over: Record<string, unknown> = {}) {
  const made = await createWorker(s.deps, { name: "gaming-pc", agents: ["codex"], maxJobs: 1, ...over });
  assert.ok("token" in made);
  return made as { id: string; token: string };
}

test("every worker call without a good token is refused the same way, and learns nothing", async () => {
  const s = setup();
  const w = await worker(s);
  for (const op of ["register", "heartbeat", "claim", "progress", "finish"]) {
    const none = await call(s.deps, op, null, {}, "j1");
    const wrong = await call(s.deps, op, "wk_wrong", {}, "j1");
    assert.equal(none.status, 401);
    assert.deepEqual(wrong, none);
  }
  assert.equal((await call(s.deps, "heartbeat", w.token, { running: [] })).status, 200);
});

test("register records the worker's CLIs and limits and tells it the timings", async () => {
  const s = setup();
  const w = await worker(s);
  const done = await call(s.deps, "register", w.token, { name: "pc", version: "1.0.0", agents: ["codex"], maxJobs: 2 });
  assert.equal(done.status, 200);
  assert.equal((done.body as { worker: string }).worker, w.id);
  assert.ok((done.body as { leaseSeconds: number }).leaseSeconds > 0);
  assert.equal((await workersView(s.deps))[0].online, true);
  assert.deepEqual((await workersView(s.deps))[0].agents, ["codex"]);
  for (const bad of [{ agents: ["rm -rf"] }, { agents: "codex" }, { maxJobs: 0 }, { maxJobs: 99 }, { version: "x".repeat(500) }]) {
    assert.equal((await call(s.deps, "register", w.token, { version: "1", agents: ["codex"], maxJobs: 1, ...bad })).status, 400);
  }
});

test("claim returns nothing for an empty queue and, after the wait, says so", async () => {
  const s = setup();
  const w = await worker(s);
  const out = await call(s.deps, "claim", w.token, { wait: 8 });
  assert.deepEqual(out.body, { job: null, disabled: false });
});

test("claim hands over the job with a fresh claim id and a read-only token for its repository", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s, "j1", { repo: "acme/web", model: "gpt-6-astra" });
  const old = await call(s.deps, "claim", w.token, { wait: 0 });
  assert.equal((old.body as { job: unknown }).job, null, "older daemons cannot silently ignore a model");
  assert.deepEqual(s.mints, []);
  assert.equal(s.store.state.jobs.j1.status, "queued");
  const out = await call(s.deps, "claim", w.token, { wait: 0, supportsModel: true });
  const job = (out.body as { job: Record<string, unknown> }).job;
  assert.equal(job.id, "j1");
  assert.equal(job.claim, "claim-2");
  assert.equal(job.prompt, "the prompt");
  assert.equal(job.model, "gpt-6-astra");
  assert.equal(job.repo, "acme/web");
  assert.equal(job.readToken, "ghs_readonlytoken0123456789abcdef");
  assert.equal(job.seconds, 1800);
  assert.deepEqual(s.mints, ["acme/web"]);
  assert.equal(JSON.stringify(s.store.state).includes("ghs_"), false, "the token is never stored in the queue");
  assert.equal((await call(s.deps, "claim", w.token, { wait: 0 })).body.job, null, "its one slot is taken");
});

test("a job with no repository gets no token, and a token that can't be minted just means none", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s, "j1");
  assert.equal(((await call(s.deps, "claim", w.token, { wait: 0 })).body as { job: { readToken?: string } }).job.readToken, undefined);
  const t = setup();
  t.deps.readToken = async () => {
    throw new Error("no app");
  };
  const x = await worker(t);
  await queue(t, "j1", { repo: "acme/web" });
  const got = (await call(t.deps, "claim", x.token, { wait: 0 })).body as { job: { id: string; readToken?: string } };
  assert.equal(got.job.id, "j1");
  assert.equal(got.job.readToken, undefined);
});

test("a job offered during the hold is picked up on the next claim", async () => {
  const s = setup();
  const w = await worker(s);
  let polls = 0;
  const sleep = s.deps.sleep;
  s.deps.sleep = async (ms) => {
    polls++;
    await queue(s);
    await sleep(ms);
  };
  const start = s.now();
  assert.equal((await call(s.deps, "claim", w.token, { wait: 60 })).body.job, null);
  assert.equal(polls, 1);
  assert.equal(s.now() - start, 25_000);
  const out = await call(s.deps, "claim", w.token, { wait: 25 });
  assert.equal((out.body as { job: { id: string } }).job.id, "j1");
});

test("a disabled worker claims nothing and is told it is disabled", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s);
  await setWorkerDisabled(s.deps, w.id, true);
  s.deps.sleep = async () => assert.fail("disabled claims must return immediately");
  assert.deepEqual((await call(s.deps, "claim", w.token, { wait: 25 })).body, { job: null, disabled: true });
  assert.equal((await call(s.deps, "heartbeat", w.token, { running: [] })).body.disabled, true);
});

test("heartbeat renews leases and returns the jobs to stop", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s);
  const claim = ((await call(s.deps, "claim", w.token, { wait: 0 })).body as { job: { claim: string } }).job.claim;
  assert.deepEqual((await call(s.deps, "heartbeat", w.token, { running: [{ job: "j1", claim }] })).body, { disabled: false, stop: [] });
  await s.store.update((state) => requestStop(state, "j1"));
  assert.deepEqual((await call(s.deps, "heartbeat", w.token, { running: [{ job: "j1", claim }] })).body.stop, ["j1"]);
  assert.equal((await call(s.deps, "heartbeat", w.token, { running: "x" })).status, 400);
});

test("finish stores the result once, redacted, and a stale claim gets 409", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s);
  const claim = ((await call(s.deps, "claim", w.token, { wait: 0 })).body as { job: { claim: string } }).job.claim;
  const stale = await call(s.deps, "finish", w.token, { claim: "old", outcome: "ok", answer: "x" }, "j1");
  assert.equal(stale.status, 409);
  assert.equal((stale.body as { code: string }).code, "claim_lost");
  const body = { claim, outcome: "ok", answer: "done with ghp_abcdefghijklmnopqrstuvwxyz0123456789" };
  assert.equal((await call(s.deps, "finish", w.token, body, "j1")).status, 200);
  assert.equal((await call(s.deps, "finish", w.token, body, "j1")).status, 200, "the same claim may say it twice");
  assert.equal(s.store.state.jobs.j1.result?.answer, "done with [removed]");
  assert.equal((await call(s.deps, "finish", w.token, { claim, outcome: "weird" }, "j1")).status, 400);
  assert.equal((await call(s.deps, "finish", w.token, { claim, outcome: "ok" }, "nope")).status, 404);
});

test("one worker can't touch another worker's job", async () => {
  const s = setup();
  const a = await worker(s);
  const b = await worker(s, { name: "vm" });
  await queue(s);
  const claim = ((await call(s.deps, "claim", a.token, { wait: 0 })).body as { job: { claim: string } }).job.claim;
  // The claim id is the proof, but the worker must also be the holder.
  assert.equal((await call(s.deps, "finish", b.token, { claim, outcome: "ok", answer: "stolen" }, "j1")).status, 409);
  assert.equal(s.store.state.jobs.j1.status, "claimed");
});

test("progress edits the status line, redacted and throttled", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s);
  const claim = ((await call(s.deps, "claim", w.token, { wait: 0 })).body as { job: { claim: string } }).job.claim;
  assert.equal((await call(s.deps, "progress", w.token, { claim, text: "reading ghp_abcdefghijklmnopqrstuvwxyz0123456789" }, "j1")).status, 200);
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0].text, /gaming-pc/);
  assert.equal(s.posts[0].text.includes("ghp_"), false);
  await call(s.deps, "progress", w.token, { claim, text: "again" }, "j1");
  assert.equal(s.posts.length, 1, "too soon");
  s.tick(11_000);
  await call(s.deps, "progress", w.token, { claim, text: "later" }, "j1");
  assert.equal(s.posts.length, 2);
  assert.equal((await call(s.deps, "progress", w.token, { claim: "old", text: "x" }, "j1")).status, 409);
});

test("admin: a worker is made with a token shown once; the view never has it or its hash", async () => {
  const s = setup();
  const made = await createWorker(s.deps, { name: "gaming-pc", agents: ["codex"], maxJobs: 1 });
  assert.ok("token" in made && made.token.startsWith("wk_"));
  const view = JSON.stringify(await workersView(s.deps));
  assert.equal(view.includes((made as { token: string }).token), false);
  assert.equal(view.includes("hash"), false);
  assert.ok("problem" in (await createWorker(s.deps, { name: "", agents: ["codex"], maxJobs: 1 })));
  assert.ok("problem" in (await createWorker(s.deps, { name: "x", agents: ["nope"], maxJobs: 1 })));
});

test("admin: the view shows online state, running jobs and last heartbeat; removal revokes the token", async () => {
  const s = setup();
  const w = await worker(s);
  await call(s.deps, "heartbeat", w.token, { running: [] });
  await queue(s);
  await call(s.deps, "claim", w.token, { wait: 0 });
  let [row] = await workersView(s.deps);
  assert.equal(row.online, true);
  assert.equal(row.jobs.length, 1);
  assert.equal(row.jobs[0].id, "j1");
  s.tick(90_000);
  [row] = await workersView(s.deps);
  assert.equal(row.online, false, "no contact for 90 seconds");
  await removeWorkerById(s.deps, w.id);
  assert.equal((await call(s.deps, "heartbeat", w.token, { running: [] })).status, 401);
  assert.equal(s.store.state.jobs.j1.status, "queued");
});

test("retry handover only grants the time left from the first claim", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s);
  await call(s.deps, "claim", w.token);
  s.tick(100_000);
  const retry = await call(s.deps, "claim", w.token);
  assert.equal((retry.body.job as { seconds: number }).seconds, 1700);
});

test("token issuance time consumes both execution budget and claim lease", async () => {
  const s = setup();
  const w = await worker(s);
  await queue(s, "j1", { repo: "o/r" });
  s.deps.readToken = async () => { s.tick(20_000); return undefined; };
  const out = await call(s.deps, "claim", w.token);
  const job = out.body.job as { seconds: number; leaseSeconds: number };
  assert.equal(job.seconds, 1780);
  assert.equal(job.leaseSeconds, 70);
});

test("one idle worker stays online under 400 Redis commands per hour", async (t) => {
  const s = setup();
  const w = await worker(s);
  const abort = new AbortController();
  const wakeups: { at: number; wake: () => void }[] = [];
  const sleep = (ms: number) => new Promise<void>((wake) => wakeups.push({ at: s.now() + ms, wake }));
  s.deps.sleep = sleep;
  let reads = 0, writes = 0, beats = 0;
  s.deps.store = {
    async update(change) {
      reads++;
      const before = JSON.stringify(s.store.state);
      const result = change(s.store.state);
      if (JSON.stringify(s.store.state) !== before) writes++;
      return result;
    },
  };
  const daemon = new Worker({
    config: { name: "pc", agents: ["codex"], maxJobs: 1 },
    now: s.now, sleep, log: () => {},
    runner: { start: () => assert.fail("idle") },
    client: {
      async register(info) {
        const response = await call(s.deps, "register", w.token, info);
        reads = writes = 0; // Exclude one-time registration.
        return response.body as Registered;
      },
      async heartbeat(running) {
        beats++;
        return (await call(s.deps, "heartbeat", w.token, { running })).body as { disabled: boolean; stop: string[] };
      },
      async claim(wait) {
        const response = await call(s.deps, "claim", w.token, { wait });
        assert.equal(response.body.job, null);
        return { job: null };
      },
      progress: async () => assert.fail("idle"),
      finish: async () => assert.fail("idle"),
    },
  });
  const end = s.now() + 3_600_000;
  const run = daemon.run(abort.signal);
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    const next = Math.min(...wakeups.map(({ at }) => at));
    assert.ok(Number.isFinite(next));
    s.tick(Math.min(end, next) - s.now());
    assert.ok(anyEligible(s.store.state, "codex", s.now()));
    if (next >= end) break;
    for (const entry of wakeups.filter(({ at }) => at === next)) {
      wakeups.splice(wakeups.indexOf(entry), 1);
      entry.wake();
    }
  }
  const commands = reads + 3 * writes; // GET plus EVAL and its internal GET/SET.
  t.diagnostic(JSON.stringify({ reads, writes, beats, commands }));
  abort.abort();
  for (const entry of wakeups) entry.wake();
  await run;
  assert.equal(beats, 0);
  assert.ok(commands <= 400);
});
