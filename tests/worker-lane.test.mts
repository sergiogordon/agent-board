import assert from "node:assert/strict";
import { test } from "node:test";
import { accessNote } from "../lib/access.ts";
import { LIMITS, prompt, readEnv } from "../lib/agents.ts";
import { AGENTS } from "../lib/agents.ts";
import { addWorker, claimNext, finish, hashToken, heartbeat, ONLINE_SECONDS } from "../lib/queue.ts";
import { memoryStore } from "../lib/queue-store.ts";
import { laneOpen, mayOffer, offerJob, peek, repoOf, takeBack, workerNote, workerOutcome, workerPrompt } from "../lib/worker-lane.ts";

const NOW = 2_000_000_000_000;
const on = { WORKER_QUEUE: "on" };
const job = { agent: "codex" as const, id: "m1", thread: "t1", channel: "inbox" };

function withWorker(store = memoryStore()) {
  const id = addWorker(store.state, { name: "pc", hash: hashToken("t"), agents: ["codex"], maxJobs: 1 }, NOW);
  heartbeat(store.state, id, [], NOW);
  return { store, id };
}

test("fallback: with the queue off, with a grant, for other agents, or with no worker online, the job goes to Sandbox", async () => {
  const { store } = withWorker();
  assert.equal(await laneOpen(store, job, on, NOW), true);
  assert.equal(await laneOpen(store, job, {}, NOW), false, "switch off");
  assert.equal(await laneOpen(null, job, on, NOW), false, "no store");
  assert.equal(await laneOpen(store, { ...job, grant: { repo: "a/b", level: "changes" } }, on, NOW), false, "approved jobs need the sandbox's write path");
  assert.equal(await laneOpen(store, { ...job, agent: "claude" as never }, on, NOW), false);
  assert.equal(await laneOpen(store, job, on, NOW + (ONLINE_SECONDS + 1) * 1000), false, "the PC went to sleep");
  assert.equal(await laneOpen(memoryStore(), job, on, NOW), false, "no worker at all");
});

test("an unclaimed offer is withdrawn after the wait and can then never be claimed late", async () => {
  const { store, id } = withWorker();
  await offerJob(store, { ...job }, "status-1", "prompt", undefined, NOW);
  assert.equal((await peek(store, "codex:m1", false, NOW)).state, "queued");
  assert.equal(await takeBack(store, "codex:m1", NOW + 60_000), "withdrawn");
  assert.equal(claimNext(store.state, id, NOW + 61_000, "c"), null);
  assert.equal((await peek(store, "codex:m1", false, NOW + 62_000)).state, "gone");
});

test("a claim that lands first beats the withdrawal", async () => {
  const { store, id } = withWorker();
  await offerJob(store, { ...job }, "status-1", "prompt", "acme/web", NOW);
  claimNext(store.state, id, NOW + 59_000, "c1");
  assert.equal(await takeBack(store, "codex:m1", NOW + 60_000), "claimed");
  assert.equal((await peek(store, "codex:m1", false, NOW + 60_000)).state, "claimed");
});

test("a person's stop reaches the worker through the queue", async () => {
  const { store, id } = withWorker();
  await offerJob(store, { ...job }, "s", "p", undefined, NOW);
  claimNext(store.state, id, NOW, "c1");
  await peek(store, "codex:m1", true, NOW + 1000);
  assert.deepEqual(heartbeat(store.state, id, [{ job: "codex:m1", claim: "c1" }], NOW + 2000).stop, ["codex:m1"]);
});

test("the worker prompt is the Sandbox prompt with only its login paragraph replaced", () => {
  const env = readEnv({});
  const input = { agent: AGENTS.codex, channel: "inbox", thread: [{ id: "m1", text: "hi", createdAt: "", by: { actor: "x" }, author: { handle: "serg" } }], asked: "m1", actors: [], env };
  const sandbox = prompt(input);
  const worker = workerPrompt(sandbox);
  assert.ok(sandbox.includes(accessNote({})));
  assert.ok(worker.includes(workerNote()));
  assert.equal(worker.includes(accessNote({})), false);
  assert.ok(worker.includes("APPROVAL NEEDED: repo=owner/name"));
  assert.ok(worker.includes(">>> [serg] hi"));
});

test("the repository comes from a Repository: line, in the asked message first", () => {
  assert.equal(repoOf(["Repository: acme/web\nProject: x", "Repository: other/repo"]), "acme/web");
  assert.equal(repoOf([undefined, "hi\nRepository: acme/web "]), "acme/web");
  assert.equal(repoOf(["Repository: ../etc/passwd"]), undefined);
  assert.equal(repoOf(["Repository: a/b; rm -rf /"]), undefined);
  assert.equal(repoOf(["no repo here"]), undefined);
});

test("only an unapproved Codex job is offered at all", () => {
  assert.equal(mayOffer(job, on), true);
  assert.equal(mayOffer({ ...job, grant: {} }, on), false);
  assert.equal(mayOffer({ ...job, agent: "gemini" as never }, on), true);
});

test("worker results read like Sandbox ones: answer, limit, stop, failure and loss", () => {
  const base = { startedAt: NOW - 90_000 };
  assert.deepEqual(workerOutcome({ ...base, result: { outcome: "ok", answer: "done" } }, "finished", false, NOW), { note: null, text: "done" });
  assert.match(workerOutcome({ ...base, result: { outcome: "timeout", answer: "part" } }, "finished", false, NOW).note ?? "", new RegExp(`${LIMITS.jobSeconds / 60}-minute limit`));
  assert.equal(workerOutcome({ ...base, result: { outcome: "stopped" } }, "finished", false, NOW).note, "Stopped after 1m 30s.");
  assert.equal(workerOutcome({ ...base }, "running", true, NOW).note, "Stopped after 1m 30s.");
  assert.match(workerOutcome({ ...base, result: { outcome: "failed", problem: "boom" } }, "finished", false, NOW).note ?? "", /couldn't finish[\s\S]*boom/);
  assert.match(workerOutcome({ ...base, result: { outcome: "ok", answer: "" } }, "finished", false, NOW).note ?? "", /couldn't finish/);
  assert.match(workerOutcome({ ...base }, "lost", false, NOW).note ?? "", /went away/);
  const long = workerOutcome({ ...base, result: { outcome: "ok", answer: "x".repeat(20_000) } }, "finished", false, NOW);
  assert.equal(long.full?.length, 20_000, "the report hook still gets the whole answer");
  assert.ok((long.text?.length ?? 0) < 10_000);
});

test("a finished job's result survives for the workflow to read, once", async () => {
  const { store, id } = withWorker();
  await offerJob(store, { ...job }, "s", "p", undefined, NOW);
  claimNext(store.state, id, NOW, "c1");
  finish(store.state, "codex:m1", "c1", { outcome: "ok", answer: "A" }, NOW + 5, id);
  assert.equal((await peek(store, "codex:m1", false, NOW + 6)).state, "finished");
  assert.equal(store.state.jobs["codex:m1"].prompt, undefined, "the prompt is dropped once the job ends");
});

test("only advertised native models reach a PC, and the selected model survives the queue", async () => {
  const { store, id } = withWorker();
  const { workerModel } = await import("../lib/worker-lane.ts");
  const env = { ...on, CODEX_MODEL: "gpt-6-sol" };
  assert.equal(workerModel(job, "", env), "gpt-6-sol");
  assert.equal(workerModel(job, "", on), "");
  assert.equal(workerModel(job, "Model: openai/gpt-6-astra", env), null);
  assert.equal(workerModel(job, "Codex model: --bad", env), null);
  assert.equal(workerModel(job, "Model: unknown", { ...env, CODEX_MODELS: "gpt-6-sol" }), null);
  assert.equal(workerModel({ ...job, grant: {} }, "", env), null);
  assert.equal(workerModel({ ...job, agent: "claude" }, "", env), null);
  const model = workerModel(job, "Model: gpt-6-astra", env);
  assert.equal(model, "gpt-6-astra");
  await offerJob(store, job, "s", "p", undefined, NOW, model);
  store.state.workers[id].agents = [];
  assert.equal(await laneOpen(store, job, env, NOW), false);
  assert.equal(claimNext(store.state, id, NOW, "c"), null);
  store.state.workers[id].agents = ["codex"];
  assert.equal(claimNext(store.state, id, NOW, "c")?.model, model);
});

test("subscription, gateway and invalid selections", async () => {
  const {workerModel: pick} = await import("../lib/worker-lane.ts");
  const claude = {...job, agent:"claude" as const};
  assert.equal(pick(claude,"Lane: gateway",on),"anthropic/claude-sonnet-4.6");
  assert.equal(pick(claude,"Lane: max",on),null);
  assert.equal(pick({...job,agent:"gemini"},"",on),"gemini-3.5-flash");
  for (const text of ["Model: fake","Model: bad name","[model: ]","Lane: typo"])
    assert.equal(pick(job,text,on),null);
});
