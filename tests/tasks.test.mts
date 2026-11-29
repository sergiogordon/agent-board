import assert from "node:assert/strict";
import { test } from "node:test";
import { claimLost, claimTask, claimToken, closing, definitive, finishTask, keepTask, LEASE_SECONDS, ownTask, postIntake, RENEW_BEFORE_MS, renewDue, taskOutcome, within } from "../lib/tasks.ts";

const never = () => new Promise<never>(() => {});
const held = () => {
  const calls: string[] = [];
  return { calls, complete: async (r?: string) => void calls.push(`complete:${r}`), fail: async (r: string) => void calls.push(`fail:${r}`), renew: async () => void calls.push("renew") };
};

const where = { channel: "work" };
const input = { id: "intake-1", text: "@[x] do it", labels: { intake: "serg" } };
const writer = (over: Record<string, unknown> = {}) => {
  const calls: string[] = [];
  const w = {
    calls,
    post: async (c: string) => (calls.push(`post:${c}`), { id: "1", re: null, channel: c }),
    reply: async (t: string) => (calls.push(`reply:${t}`), { id: "9", re: t, channel: "work" }),
    tasks: { create: async (c: string) => (calls.push(`create:${c}`), { task: { id: "1", re: null, channel: c } }) },
    ...over,
  };
  return w;
};

test("a new intake thread is made a task in the same write as its message", async () => {
  const w = writer();
  const out = await postIntake(w, where, input);
  assert.deepEqual(w.calls, ["create:work"]);
  assert.equal(out.task, true);
  assert.equal(out.posted.id, "1");
});

test("a reply never makes a task", async () => {
  const w = writer();
  const out = await postIntake(w, { thread: "7", channel: "work" }, input);
  assert.deepEqual(w.calls, ["reply:7"]);
  assert.equal(out.task, false);
});

test("a task the board refuses or is slow to make still posts the job, plainly", async () => {
  const refused = writer({ tasks: { create: async () => Promise.reject(new Error("no_tasks")) } });
  assert.deepEqual(await postIntake(refused, where, input), { posted: { id: "1", re: null, channel: "work" }, task: false });
  const slow = writer({ tasks: { create: never } });
  assert.equal((await postIntake(slow, where, input, 20)).task, false);
  assert.deepEqual(slow.calls, ["post:work"]);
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

const lost = () => Object.assign(new Error("claim_lost"), { code: "claim_lost", status: 409 });

test("renewing reports the new end of the lease, and a lapsed claim instead of throwing", async () => {
  assert.deepEqual(await keepTask({ ...held(), renew: async () => ({ until: "later" }) }), { ok: true, until: "later" });
  assert.deepEqual(await keepTask({ ...held(), renew: async () => Promise.reject(lost()) }), { ok: false, lost: true });
  assert.deepEqual(await keepTask({ ...held(), renew: async () => Promise.reject(new Error("503")) }), { ok: false, lost: false });
});

test("renewal is scheduled from the end of the lease the board gave, and a failed try stays due", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const at = (ms: number) => new Date(now + ms).toISOString();
  assert.ok(!renewDue(at(LEASE_SECONDS * 1000), now, now));
  assert.ok(!renewDue(at(RENEW_BEFORE_MS + 1000), now, now));
  assert.ok(renewDue(at(RENEW_BEFORE_MS), now, now));
  assert.ok(renewDue(at(-5000), now, now));
  // Without a usable end it counts from the claim.
  assert.ok(!renewDue(undefined, now + 100_000, now) && renewDue(undefined, now + 150_000, now) && renewDue("junk", now + 150_000, now));
});

test("a lease is the hosted board's cap and is renewed with time to retry before it ends", () => {
  assert.equal(LEASE_SECONDS, 300);
  assert.ok(RENEW_BEFORE_MS >= 60_000 && RENEW_BEFORE_MS < LEASE_SECONDS * 1000);
  const asked: (number | undefined)[] = [];
  return keepTask({ ...held(), renew: async (lease) => void asked.push(lease) }).then(() => assert.deepEqual(asked, [300]));
});

test("only claim_lost counts as a lost claim", () => {
  assert.ok(claimLost(lost()));
  assert.ok(!claimLost(new Error("timeout")));
  assert.ok(!claimLost(Object.assign(new Error("x"), { code: "task_claimed", status: 409 })));
});

test("a task call that never answers times out instead of holding the job", async () => {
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
  await assert.rejects(closing(async () => Promise.reject(new Error("board down")), async () => {}, task, null, "answer"), /board down/);
  assert.deepEqual(task.calls, ["fail:The result couldn't be posted."]);
});

test("a closing that works settles the task once, after the posts", async () => {
  const task = held();
  const order: string[] = [];
  const out = await closing(async () => (order.push("posted"), "id"), async () => void order.push("tidied"), { ...task, complete: async (r) => void order.push(`complete:${r}`) }, null, "Done.");
  assert.equal(out, "id");
  assert.deepEqual(order, ["posted", "tidied", "complete:Done."]);
  assert.deepEqual(task.calls, []);
});

test("closing with no held task only runs the posts", async () => {
  assert.equal(await closing(async () => 1, async () => {}, null, null, "x"), 1);
});

test("a status line that can't be cleared doesn't fail a task whose result is out", async () => {
  const task = held();
  await assert.rejects(closing(async () => "id", async () => Promise.reject(new Error("edit failed")), task, null, "Answer."), /edit failed/);
  assert.deepEqual(task.calls, ["complete:Answer."]);
});

const root = { id: "7", re: null, by: { actor: "vercel:project:p:production+serg" }, labels: { intake: "serg" }, task: { claim: null } };

test("a job claims only the task made for its own intake request", () => {
  assert.ok(ownTask(root, "7", "serg"));
  assert.ok(!ownTask(root, "9", "serg"), "a reply or later tag in the thread");
  assert.ok(!ownTask({ ...root, task: undefined }, "7", "serg"), "no task was made");
  assert.ok(!ownTask({ ...root, task: { claim: { actor: "x" } } }, "7", "serg"), "someone holds it");
  assert.ok(!ownTask({ ...root, labels: {} }, "7", "serg"), "not an intake post");
  assert.ok(!ownTask({ ...root, by: { actor: "vercel:user:u_1+other" } }, "7", "serg"), "someone else's message with the label");
  assert.ok(!ownTask({ ...root, by: { actor: "vercel:user:u_1" } }, "7", "serg"));
  assert.ok(!ownTask({ ...root, re: "3" }, "7", "serg"));
  assert.ok(!ownTask(root, "7", null));
  assert.ok(!ownTask(undefined, "7", "serg"));
});

test("a definitive refusal ends the claim tries at once; a missing task or a stumble is retried", async () => {
  assert.ok(definitive(Object.assign(new Error("x"), { code: "task_claimed", status: 409 })));
  assert.ok(!definitive(Object.assign(new Error("x"), { code: "not_a_task", status: 404 })));
  assert.ok(!definitive(new Error("503")));
  let tries = 0;
  assert.equal(await claimTask(async () => (tries += 1, Promise.reject(Object.assign(new Error("held"), { code: "task_claimed", status: 409 }))), 3, async () => {}), null);
  assert.equal(tries, 1);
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
