import assert from "node:assert/strict";
import { test } from "node:test";
import { claimTask, finishTask, keepTask, openTask, taskOutcome, taskTarget } from "../lib/tasks.ts";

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
  assert.deepEqual(proof, { epoch: 4, token: "t" });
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

test("renewing reports a lapsed claim instead of throwing", async () => {
  assert.ok(await keepTask(held()));
  assert.equal(await keepTask({ ...held(), renew: async () => Promise.reject(new Error("claim_lost")) }), false);
});
