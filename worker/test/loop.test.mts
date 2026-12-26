import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, type Claimed, type Client } from "../src/api.mts";
import { makeLogger } from "../src/log.mts";
import { PROGRESS_EVERY_MS, Worker } from "../src/loop.mts";
import { antigravityReady } from "../src/loop.mts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Handle, Result, Runner } from "../src/runner.mts";

const job = (id: string): Claimed => ({ id, claim: `c-${id}`, agent: "codex", prompt: "p", seconds: 1800, leaseSeconds: 90 });

function setup(over: { sleep?: (ms: number) => Promise<void>; maxJobs?: number; queue?: Claimed[]; beat?: () => Promise<{ disabled: boolean; stop: string[] }> } = {}) {
  const calls: string[] = [];
  const queue = [...(over.queue ?? [])];
  const handles = new Map<string, { resolve(r: Result): void; killed: boolean; progress: (t: string) => void }>();
  const client: Client = {
    register: async () => ({ worker: "w", claimSeconds: 60, leaseSeconds: 90, heartbeatSeconds: 15 }),
    heartbeat: over.beat ?? (async () => ({ disabled: false, stop: [] })),
    claim: async () => (calls.push("claim"), { job: queue.shift() ?? null }),
    progress: async (j, _c, text) => void calls.push(`progress:${j}:${text}`),
    finish: async (j, _c, r) => void calls.push(`finish:${j}:${r.outcome}`),
  };
  const runner: Runner = {
    start(j, progress) {
      let resolve!: (r: Result) => void;
      const done = new Promise<Result>((r) => (resolve = r));
      const state = { resolve, killed: false, progress };
      handles.set(j.id, state);
      const handle: Handle = { done, kill: () => ((state.killed = true), resolve({ outcome: "stopped" })) };
      return handle;
    },
  };
  let time = 1_000_000;
  const logs: string[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let timerId = 0;
  const worker = new Worker({ config: { name: "pc", agents: ["codex"], maxJobs: over.maxJobs ?? 1 }, client, runner, log: (m) => logs.push(m), now: () => time, timer: ((fn: () => void, ms: number) => { const id = ++timerId; timers.set(id, { at: time + ms, fn }); return id; }) as unknown as typeof setTimeout, clearTimer: ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout, sleep: over.sleep ?? (async () => {}) });
  return { worker, client, calls, handles, logs, tick: (ms: number) => { time += ms; for (const [id, timer] of timers) if (timer.at <= time) { timers.delete(id); timer.fn(); } } };
}
const settle = () => new Promise((r) => setImmediate(r));

test("registration omits Antigravity until its private login is ready", async t => {
  const home = mkdtempSync(join(tmpdir(), "worker-ready-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = setup();
  const d = (s.worker as unknown as { d: { config: { home: string; agents: string[] }; client: Client } }).d;
  d.config.home = home;
  d.config.agents = ["codex", "antigravity"];
  const advertised: string[][] = [];
  d.client.register = async info => { advertised.push(info.agents); return { worker: "w", claimSeconds: 60, leaseSeconds: 90, heartbeatSeconds: 15 }; };
  await s.worker.register();
  assert.deepEqual(advertised[0], ["codex"]);
  const dir = join(home, ".gemini/antigravity-cli");
  mkdirSync(dir, { recursive: true });
  const login = join(dir, "antigravity-oauth-token");
  writeFileSync(login, "", { mode: 0o600 });
  assert.ok(!antigravityReady(home), "an empty login is unavailable");
  writeFileSync(login, "token", { mode: 0o600 });
  chmodSync(login, 0o644);
  assert.ok(!antigravityReady(home), "a public login is unavailable");
  chmodSync(login, 0o600);
  assert.ok(antigravityReady(home));
  await s.worker.register();
  assert.deepEqual(advertised[1], ["codex", "antigravity"]);
});

test("a claimed job runs and its result is reported", async () => {
  const s = setup({ queue: [job("a")] });
  assert.equal(await s.worker.claimOnce(), true);
  s.handles.get("a")!.resolve({ outcome: "ok", answer: "hi" });
  await settle();
  assert.ok(s.calls.includes("finish:a:ok"));
  assert.equal(s.worker.jobs.size, 0);
});

test("no claim is made while every slot is busy", async () => {
  const s = setup({ queue: [job("a"), job("b")] });
  await s.worker.claimOnce();
  assert.equal(await s.worker.claimOnce(), false);
  assert.equal(s.calls.filter((c) => c === "claim").length, 1);
});

test("disabled from the board kills running jobs without reporting, and stops claiming", async () => {
  let disabled = false;
  const s = setup({ queue: [job("a"), job("b")], maxJobs: 2, beat: async () => ({ disabled, stop: [] }) });
  await s.worker.claimOnce();
  disabled = true;
  await s.worker.heartbeatOnce();
  await settle();
  assert.ok(s.handles.get("a")!.killed);
  assert.ok(!s.calls.some((c) => c.startsWith("finish:")));
  assert.equal(await s.worker.claimOnce(), false);
  assert.equal(s.calls.filter((c) => c === "claim").length, 1);
});

test("a job on the stop list is killed and reported as stopped", async () => {
  const s = setup({ queue: [job("a")], beat: async () => ({ disabled: false, stop: ["a"] }) });
  await s.worker.claimOnce();
  await s.worker.heartbeatOnce();
  await settle();
  assert.ok(s.handles.get("a")!.killed);
  assert.ok(s.calls.includes("finish:a:stopped"));
});

test("a lost claim on finish drops the job quietly", async () => {
  const s = setup({ queue: [job("a")] });
  (s.worker as unknown as { d: { client: Client } }).d.client.finish = async () => {
    throw new ApiError(409, "claim_lost");
  };
  await s.worker.claimOnce();
  s.handles.get("a")!.resolve({ outcome: "ok", answer: "x" });
  await settle();
  assert.equal(s.worker.jobs.size, 0);
  assert.ok(s.logs.some((l) => l.includes("claim lost")));
});

test("a lost claim on progress kills the container and nothing is reported", async () => {
  const s = setup({ queue: [job("a")] });
  (s.worker as unknown as { d: { client: Client } }).d.client.progress = async () => {
    throw new ApiError(409, "claim_lost");
  };
  await s.worker.claimOnce();
  s.handles.get("a")!.progress("working");
  await settle();
  assert.ok(s.handles.get("a")!.killed);
  assert.ok(!s.calls.some((c) => c.startsWith("finish:")));
});

test("progress is throttled", async () => {
  const s = setup({ queue: [job("a")] });
  await s.worker.claimOnce();
  const p = s.handles.get("a")!.progress;
  p("one");
  p("two");
  s.tick(PROGRESS_EVERY_MS + 1);
  p("three");
  await settle();
  assert.deepEqual(s.calls.filter((c) => c.startsWith("progress")), ["progress:a:one", "progress:a:three"]);
});

test("a refused token stops claiming like a kill switch", async () => {
  const s = setup({ queue: [job("a")], beat: async () => { throw new ApiError(401, "no"); } });
  await s.worker.claimOnce();
  await s.worker.heartbeatOnce();
  assert.equal(s.worker.disabled, true);
  assert.ok(s.handles.get("a")!.killed);
});

test("the logger never prints the token", () => {
  const out: string[] = [];
  const log = makeLogger(["w_0123456789abcdef0123"], (l) => out.push(l));
  log("calling with w_0123456789abcdef0123 now");
  assert.ok(!out[0].includes("w_0123456789abcdef0123"));
  assert.ok(out[0].includes("[removed]"));
});


test("lease deadline kills a disconnected worker even while heartbeat is hung", async () => {
  const s = setup({ queue: [job("a")], beat: () => new Promise(() => {}) });
  await s.worker.claimOnce();
  void s.worker.heartbeatOnce();
  s.tick(89_999);
  assert.equal(s.handles.get("a")!.killed, false);
  s.tick(1);
  await settle();
  assert.equal(s.handles.get("a")!.killed, true);
  assert.ok(!s.calls.some((c) => c.startsWith("finish:")));
});

test("successful heartbeat renews local lease, failed renewals cannot extend it", async () => {
  let fail = false;
  const s = setup({ queue: [job("a")], beat: async () => { if (fail) throw new Error("offline"); return { disabled: false, stop: [] }; } });
  await s.worker.claimOnce();
  s.tick(60_000);
  await s.worker.heartbeatOnce();
  fail = true;
  s.tick(30_000);
  await s.worker.heartbeatOnce();
  assert.equal(s.handles.get("a")!.killed, false);
  s.tick(60_000);
  await settle();
  assert.equal(s.handles.get("a")!.killed, true);
});

test("a disabled claim pauses requests until a heartbeat confirms re-enablement", async () => {
  const s = setup();
  let claims = 0;
  s.client.claim = async () => {
    claims++;
    return { job: null, disabled: true };
  };
  await s.worker.claimOnce();
  assert.equal(s.worker.disabled, true);
  await s.worker.claimOnce();
  assert.equal(claims, 1);
  await s.worker.heartbeatOnce();
  assert.equal(s.worker.disabled, false);
  await s.worker.claimOnce();
  assert.equal(claims, 2);
});

test("a delayed claim cannot start a job after a disabling heartbeat", async () => {
  const s = setup({ beat: async () => ({ disabled: true, stop: [] }) });
  s.client.claim = async () => {
    await s.worker.heartbeatOnce();
    return { job: job("late") };
  };
  assert.equal(await s.worker.claimOnce(), false);
  assert.equal(s.handles.size, 0);
});

test("the first active heartbeat sends the claim within 15 seconds of leaving idle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const abort = new AbortController();
  const s = setup({ queue: [job("a")], sleep: (ms) => new Promise((done) => setTimeout(done, ms)) });
  const beats: { job: string; claim: string }[][] = [];
  s.client.heartbeat = async (running) => {
    beats.push(running);
    return { disabled: true, stop: [] };
  };
  const run = s.worker.run(abort.signal);
  await settle();
  assert.equal(beats.length, 0);
  t.mock.timers.tick(15_000);
  await settle();
  assert.deepEqual(beats, [[{ job: "a", claim: "c-a" }]]);
  assert.ok(s.handles.get("a")!.killed);
  abort.abort();
  t.mock.timers.tick(15_000);
  await settle();
  t.mock.timers.tick(5000);
  await run;
});
