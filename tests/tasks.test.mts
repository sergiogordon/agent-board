import assert from "node:assert/strict";
import { test } from "node:test";
import { claimLost, claimTask, claimToken, closing, finishTask, keepTask, LEASE_SECONDS, openTask, RENEW_EVERY_MS, taskOutcome, taskTarget, wantsTask, within } from "../lib/tasks.ts";

const held = () => {
  const calls: string[] = [];
  return { calls, complete: async (r?: string) => void calls.push(`complete:${r}`), fail: async (r: string) => void calls.push(`fail:${r}`), renew: async () => void calls.push("renew") };
};

test("makes a task of the thread's root, a new one or the one continued", async () => {
  assert.equal(taskTarget({ id: "7", re: null }), "7");
  assert.equal(taskTarget({ id: "9", re: "7" }), "7");
  const made: unknown[] = [];
  assert.ok(await openTask({ create: async (t) => void made.push(t) }, { id: "9", re: "7" }));
  assert.deepEqual(made, [{ re: "7" }]);
});

test("a task the board refuses never fails the intake call", async () => {
  assert.equal(await openTask({ create: async () => Promise.reject(new Error("already a task")) }, { id: "7", re: null }), false);
});

test("claims with the board's proof, and retries while the task is still being made", async () => {
  let tries = 0;
  const waits: number[] = [];
  const proof = await claimTask(async () => {
    if (++tries < 3) throw new Error("not found");
    return { epoch: 4, token: "t", until: "later" } as never;
  }, 3, async (ms) => void waits.push(ms));
  assert.deepEqual(proof, { epoch: 4, token: "t", until: "later" });
  assert.equal(waits.length, 2);
});

test("gives up with null when there is no task, without pausing after the last try", async () => {
  const waits: number[] = [];
  assert.equal(await claimTask(async () => Promise.reject(new Error("no task")), 3, async (ms) => void waits.push(ms)), null);
  assert.equal(waits.length, 2);
});

test("a clean answer completes the task with its first line", async () => {
  assert.deepEqual(taskOutcome(null, "\nFixed it.\n\nMore detail"), { done: true, result: "Fixed it." });
  const long = taskOutcome(null, "x".repeat(900));
  assert.ok(long.done && long.result.length === 500);
});

test("a note fails the task, even beside a partial answer; no answer and no note fails too", () => {
  assert.deepEqual(taskOutcome("Stopped at the 30-minute limit.", "partial"), { done: false, reason: "Stopped at the 30-minute limit." });
  assert.deepEqual(taskOutcome(null, null), { done: false, reason: "Finished without an answer." });
});

test("settles the held task the way the job ended, and says if the claim was lost", async () => {
  const done = held();
  assert.ok(await finishTask(done, null, "All good."));
  assert.deepEqual(done.calls, ["complete:All good."]);
  const failed = held();
  assert.ok(await finishTask(failed, "I couldn't finish (exit 1).", null));
  assert.deepEqual(failed.calls, ["fail:I couldn't finish (exit 1)."]);
  const lost = { ...held(), complete: async () => Promise.reject(new Error("claim_lost")) };
  assert.equal(await finishTask(lost, null, "x"), false);
});

const never = () => new Promise<never>(() => {});
const lost = () => Object.assign(new Error("claim_lost"), { code: "claim_lost", status: 409 });

test("renewing reports the new end of the lease, and a lapsed claim instead of throwing", async () => {
  assert.deepEqual(await keepTask({ ...held(), renew: async () => ({ until: "later" }) }), { ok: true, until: "later" });
  assert.deepEqual(await keepTask({ ...held(), renew: async () => Promise.reject(lost()) }), { ok: false, lost: true });
  assert.deepEqual(await keepTask({ ...held(), renew: async () => Promise.reject(new Error("503")) }), { ok: false, lost: false });
});

test("the lease is the hosted board's cap and is renewed by time, twice inside it", () => {
  assert.equal(LEASE_SECONDS, 300);
  assert.equal(RENEW_EVERY_MS, 120_000);
  assert.ok(RENEW_EVERY_MS * 2 < LEASE_SECONDS * 1000);
  const asked: (number | undefined)[] = [];
  return keepTask({ ...held(), renew: async (lease) => void asked.push(lease) }).then(() => assert.deepEqual(asked, [300]));
});

test("only claim_lost counts as a lost claim", () => {
  assert.ok(claimLost(lost()));
  assert.ok(!claimLost(new Error("timeout")));
  assert.ok(!claimLost(Object.assign(new Error("x"), { code: "task_claimed", status: 409 })));
});

test("a task call that never answers times out instead of holding the job", async () => {
  assert.equal(await openTask({ create: never }, { id: "1", re: null }, 20), false);
  assert.equal(await claimTask(never, 3, async () => {}, 20), null);
  assert.equal(await finishTask({ ...held(), complete: never }, null, "x", 20), false);
  assert.equal(await finishTask({ ...held(), fail: never }, "stopped", null, 20), false);
  assert.deepEqual(await keepTask({ ...held(), renew: never }, 20), { ok: false, lost: false });
});

test("within gives a call a signal that is aborted at the deadline", async () => {
  let signal: AbortSignal | undefined;
  await assert.rejects(within(async (s) => { signal = s; return never(); }, 10));
  assert.ok(signal?.aborted);
  assert.equal(await within(async () => 5, 50), 5);
});

test("a result post that fails still fails the task with a reason, and the error surfaces", async () => {
  const task = held();
  await assert.rejects(closing(async () => Promise.reject(new Error("board down")), task, null, "answer"), /board down/);
  assert.deepEqual(task.calls, ["fail:The result couldn't be posted."]);
});

test("a closing that works settles the task once, after the posts", async () => {
  const task = held();
  const order: string[] = [];
  const out = await closing(async () => (order.push("posted"), "id"), { ...task, complete: async (r) => void order.push(`complete:${r}`) }, null, "Done.");
  assert.equal(out, "id");
  assert.deepEqual(order, ["posted", "complete:Done."]);
  assert.deepEqual(task.calls, []);
});

test("closing with no held task only runs the posts", async () => {
  assert.equal(await closing(async () => 1, null, null, "x"), 1);
});

test("a task is claimed only for jobs intake started or asked for", () => {
  assert.ok(wantsTask({ labels: { intake: "serg" } }, {}));
  assert.ok(wantsTask({}, { labels: { intake: "serg" } }));
  assert.ok(!wantsTask({ labels: {} }, { labels: {} }));
  assert.ok(!wantsTask(undefined, undefined));
});

test("the claim token is a stable HMAC of the job, 43 characters, and none without a secret", () => {
  const a = claimToken("s3cret", "claude", "7", "9");
  assert.equal(a, claimToken("s3cret", "claude", "7", "9"));
  assert.match(a!, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, claimToken("s3cret", "claude", "7", "10"));
  assert.notEqual(a, claimToken("other", "claude", "7", "9"));
  assert.ok(!a!.includes("claude"));
  assert.equal(claimToken(undefined, "claude", "7", "9"), undefined);
});
