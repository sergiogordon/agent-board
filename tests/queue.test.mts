import assert from "node:assert/strict";
import { test } from "node:test";
import {
  abandon,
  addWorker,
  anyEligible,
  claimNext,
  emptyState,
  enqueue,
  finish,
  hashToken,
  heartbeat,
  LEASE_SECONDS,
  MAX_ATTEMPTS,
  newToken,
  ONLINE_SECONDS,
  progress,
  removeWorker,
  requestStop,
  setDisabled,
  sweep,
  withdraw,
  workerFor,
  type State,
} from "../lib/queue.ts";

const T0 = 1_000_000_000_000;
const sec = (n: number) => n * 1000;
const job = (id = "j1", over: Record<string, unknown> = {}) => ({ id, agent: "codex", thread: "t1", prompt: "do it", seconds: 1800, ...over });

function fresh(over: { agents?: string[]; maxJobs?: number } = {}): { s: State; id: string } {
  const s = emptyState();
  const id = addWorker(s, { name: "pc", hash: hashToken("wk_secret"), agents: over.agents ?? ["codex"], maxJobs: over.maxJobs ?? 1 }, T0);
  heartbeat(s, id, [], T0);
  return { s, id };
}

test("tokens are random, prefixed, and only their hash is kept", () => {
  const a = newToken();
  assert.match(a, /^wk_[\w-]{40,}$/);
  assert.notEqual(a, newToken());
  const { s } = fresh();
  assert.equal(JSON.stringify(s).includes("wk_secret"), false);
  assert.equal(workerFor(s, hashToken("wk_secret"))?.name, "pc");
});

test("auth rejection: a wrong, empty or removed token matches no worker", () => {
  const { s, id } = fresh();
  assert.equal(workerFor(s, hashToken("wk_other")), null);
  assert.equal(workerFor(s, hashToken("")), null);
  removeWorker(s, id);
  assert.equal(workerFor(s, hashToken("wk_secret")), null);
});

test("no worker online: nothing is eligible, so the job goes to the sandbox", () => {
  const s = emptyState();
  assert.equal(anyEligible(s, "codex", T0), false);
  const w = fresh();
  assert.equal(anyEligible(w.s, "codex", T0 + sec(ONLINE_SECONDS - 1)), true);
  assert.equal(anyEligible(w.s, "codex", T0 + sec(ONLINE_SECONDS + 1)), false);
});

test("a worker without the agent's CLI, a disabled worker and a full worker aren't eligible", () => {
  const a = fresh({ agents: ["other"] });
  assert.equal(anyEligible(a.s, "codex", T0), false);
  const b = fresh();
  setDisabled(b.s, b.id, true, T0);
  assert.equal(anyEligible(b.s, "codex", T0), false);
  const c = fresh();
  enqueue(c.s, job(), T0);
  claimNext(c.s, c.id, T0, "c1");
  assert.equal(anyEligible(c.s, "codex", T0), false);
});

test("claim hands the oldest matching job to one worker, with a lease", () => {
  const { s, id } = fresh({ maxJobs: 2 });
  enqueue(s, job("a", { agent: "claude" }), T0);
  enqueue(s, job("b"), T0 + 1);
  enqueue(s, job("c"), T0 + 2);
  const got = claimNext(s, id, T0 + 3, "claim-1");
  assert.equal(got?.id, "b");
  assert.equal(got?.claim, "claim-1");
  assert.equal(got?.leaseUntil, T0 + 3 + sec(LEASE_SECONDS));
  assert.equal(claimNext(s, id, T0 + 4, "claim-2")?.id, "c");
  assert.equal(claimNext(s, id, T0 + 5, "claim-3"), null, "slots are full and the claude job isn't this worker's");
});

test("two workers racing for one job: exactly one wins", () => {
  const s = emptyState();
  const one = addWorker(s, { name: "a", hash: "h1", agents: ["codex"], maxJobs: 1 }, T0);
  const two = addWorker(s, { name: "b", hash: "h2", agents: ["codex"], maxJobs: 1 }, T0);
  enqueue(s, job(), T0);
  const first = claimNext(s, one, T0, "c1");
  const second = claimNext(s, two, T0, "c2");
  assert.equal(first?.worker, one);
  assert.equal(second, null);
});

test("enqueue is idempotent, so a replayed workflow step doesn't add the job twice", () => {
  const { s } = fresh();
  enqueue(s, job(), T0);
  enqueue(s, job(), T0 + 5);
  assert.equal(Object.keys(s.jobs).length, 1);
});

test("heartbeats renew the lease; without them it expires and the job is re-queued", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  const got = claimNext(s, id, T0, "c1")!;
  heartbeat(s, id, [{ job: got.id, claim: "c1" }], T0 + sec(60));
  sweep(s, T0 + sec(LEASE_SECONDS + 10));
  assert.equal(s.jobs.j1.status, "claimed", "renewed at 60s, so still held at 100s");
  sweep(s, T0 + sec(60 + LEASE_SECONDS + 1));
  assert.equal(s.jobs.j1.status, "queued");
  assert.equal(s.jobs.j1.attempts, 1);
  assert.equal(s.jobs.j1.claim, undefined);
  assert.equal(s.jobs.j1.worker, undefined);
});

test("a re-queued job can be claimed by another worker, and the first worker's claim is then lost", () => {
  const s = emptyState();
  const one = addWorker(s, { name: "a", hash: "h1", agents: ["codex"], maxJobs: 1 }, T0);
  const two = addWorker(s, { name: "b", hash: "h2", agents: ["codex"], maxJobs: 1 }, T0);
  enqueue(s, job(), T0);
  claimNext(s, one, T0, "c1");
  const later = T0 + sec(LEASE_SECONDS + 5);
  heartbeat(s, two, [], later);
  assert.equal(claimNext(s, two, later, "c2")?.claim, "c2");
  assert.equal(finish(s, "j1", "c1", { outcome: "ok", answer: "late" }, later), "claim_lost");
  assert.deepEqual(heartbeat(s, one, [{ job: "j1", claim: "c1" }], later).stop, ["j1"]);
});

test("a job that loses its lease more than once ends as lost instead of looping", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  let now = T0;
  for (let n = 0; n < MAX_ATTEMPTS; n += 1) {
    heartbeat(s, id, [], now);
    assert.ok(claimNext(s, id, now, `c${n}`));
    now += sec(LEASE_SECONDS + 1);
    sweep(s, now);
  }
  assert.equal(s.jobs.j1.status, "lost");
});

test("withdraw: a queued job is taken back; a claimed one stays with its worker", () => {
  const { s, id } = fresh();
  enqueue(s, job("q"), T0);
  assert.equal(withdraw(s, "q", T0), "withdrawn");
  assert.equal(claimNext(s, id, T0, "c1"), null, "a withdrawn job can't be claimed");
  enqueue(s, job("r"), T0);
  claimNext(s, id, T0, "c2");
  assert.equal(withdraw(s, "r", T0), "claimed");
  assert.equal(withdraw(s, "nope", T0), "gone");
});

test("finish needs the current claim, is idempotent, and keeps the result", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  assert.equal(finish(s, "j1", "bad", { outcome: "ok", answer: "x" }, T0), "claim_lost");
  assert.equal(finish(s, "j1", "c1", { outcome: "ok", answer: "done" }, T0 + 1), "ok");
  assert.equal(finish(s, "j1", "c1", { outcome: "ok", answer: "done" }, T0 + 2), "ok");
  assert.equal(s.jobs.j1.status, "finished");
  assert.equal(s.jobs.j1.result?.answer, "done");
  assert.equal(finish(s, "nope", "c1", { outcome: "ok" }, T0), "unknown");
  // The slot is free again.
  enqueue(s, job("k"), T0 + 3);
  assert.ok(claimNext(s, id, T0 + 3, "c3"));
});

test("a stop request reaches the worker on its next heartbeat", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  assert.deepEqual(heartbeat(s, id, [{ job: "j1", claim: "c1" }], T0 + 1).stop, []);
  requestStop(s, "j1");
  assert.deepEqual(heartbeat(s, id, [{ job: "j1", claim: "c1" }], T0 + 2).stop, ["j1"]);
});

test("the kill switch: disabled workers get nothing, are told to stop, and their jobs are re-queued", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  setDisabled(s, id, true, T0 + 1);
  assert.equal(s.jobs.j1.status, "queued");
  const beat = heartbeat(s, id, [{ job: "j1", claim: "c1" }], T0 + 2);
  assert.equal(beat.disabled, true);
  assert.deepEqual(beat.stop, ["j1"]);
  assert.equal(claimNext(s, id, T0 + 3, "c2"), null);
  setDisabled(s, id, false, T0 + 4);
  heartbeat(s, id, [], T0 + 5);
  assert.ok(claimNext(s, id, T0 + 6, "c3"));
});

test("removing a worker re-queues its jobs", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  removeWorker(s, id);
  assert.equal(s.jobs.j1.status, "queued");
});

test("progress is throttled and needs the current claim", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  assert.equal(progress(s, "j1", "bad", "x", T0), "claim_lost");
  assert.equal(progress(s, "j1", "c1", "step 1", T0 + sec(1)), "post");
  assert.equal(progress(s, "j1", "c1", "step 2", T0 + sec(2)), "skip");
  assert.equal(progress(s, "j1", "c1", "step 3", T0 + sec(20)), "post");
});

test("finished jobs are pruned after an hour, so the document stays small", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  finish(s, "j1", "c1", { outcome: "ok", answer: "a" }, T0);
  sweep(s, T0 + sec(60));
  assert.ok(s.jobs.j1);
  sweep(s, T0 + sec(3601));
  assert.equal(s.jobs.j1, undefined);
});

test("an abandoned job is never given out again, even after its lease runs out", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "c1");
  abandon(s, "j1", T0 + 1);
  sweep(s, T0 + sec(LEASE_SECONDS + 5));
  assert.equal(s.jobs.j1.status, "lost");
  assert.equal(claimNext(s, id, T0 + sec(LEASE_SECONDS + 6), "c2"), null);
});


test("withdraw preserves a result completed after the last queued observation", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  assert.equal(s.jobs.j1.status, "queued");
  claimNext(s, id, T0, "c");
  finish(s, "j1", "c", { outcome: "ok", answer: "done" }, T0 + 1);
  assert.equal(withdraw(s, "j1", T0 + 2), "finished");
  assert.deepEqual(s.jobs.j1.result, { outcome: "ok", answer: "done" });
});

test("retry preserves first execution deadline and expires without a new budget", () => {
  const { s, id } = fresh();
  enqueue(s, job(), T0);
  claimNext(s, id, T0, "first");
  const deadline = T0 + sec(1800);
  sweep(s, T0 + sec(91));
  claimNext(s, id, T0 + sec(100), "second");
  assert.equal(s.jobs.j1.startedAt, T0);
  assert.equal(s.jobs.j1.deadline, deadline);
  sweep(s, deadline);
  assert.equal(s.jobs.j1.status, "finished");
  assert.equal(s.jobs.j1.result?.outcome, "timeout");
  assert.equal(claimNext(s, id, deadline, "third"), null);
});
