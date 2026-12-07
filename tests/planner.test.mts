import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS, type Env, type Line, prompt } from "../lib/agents.ts";
import { intakeText, readIntake } from "../lib/intake.ts";
import { MAX_REVIEW_ROUNDS, PLAN_HEADING, advances, approvedStep, concludes, flagged, handoffProblem, handsOff, inPlan, partOfPlan, planFirst, plannedRoot } from "../lib/planner.ts";

const site = "vercel:project:prj_1:production";
const env: Env = { owner: "vercel:user:u_1", project: "prj_1", environment: "production", on: ["codex", "claude", "gemini"] };
const actors = ["codex", "claude", "gemini"].map((key) => ({ id: `${site}+${key}`, handle: `board/${key}`, name: key }));
const line = (id: string, actor: string, text: string, labels?: Record<string, string>): Line => ({ id, text, createdAt: "", by: { actor }, author: null, labels });
const ask = (agent: keyof typeof AGENTS, thread: Line[], asked = "1") => prompt({ agent: AGENTS[agent], channel: "inbox", thread, asked, actors, env });

test("a job is planned only when asked or defaulted, and never through a Gemini that is off", () => {
  assert.equal(planFirst(undefined, undefined, ["gemini"]), false); // default off: existing intake jobs must not change route
  assert.equal(planFirst(undefined, " ON ", ["gemini"]), true);
  assert.equal(planFirst(false, "on", ["gemini"]), false); // a caller can opt one job out of the default
  assert.equal(planFirst(true, undefined, ["gemini"]), true);
  assert.equal(planFirst(true, "on", ["claude", "codex"]), false); // would tag an agent that isn't running, and the job would never start
});

test("a planned intake post tags only Gemini and keeps the flag where the prompt can see it", () => {
  const read = readIntake({ id: "a1", agent: "claude", ask: "Fix it @[x]" });
  assert.ok("job" in read);
  const text = intakeText(read.job, `${site}+gemini`, true);
  assert.match(text, /^@\[vercel:project:prj_1:production\+gemini\] #plan /);
  assert.equal(text.match(/@\[/g)?.length, 1); // a second tag would start a second agent on the same ask
  assert.ok(!intakeText(read.job, `${site}+claude`).includes("#plan "));
});

test("the plan flag must be the boolean, since the string \"false\" would read as yes", () => {
  assert.ok("problem" in readIntake({ id: "a1", agent: "claude", ask: "x", plan: "false" }));
  assert.ok("job" in readIntake({ id: "a1", agent: "claude", ask: "x", plan: false }));
  assert.ok(!flagged("the #planet is big"));
});

const gem = `${site}+gemini`;
const T = { claude: `@[${site}+claude]`, codex: `@[${site}+codex]` };
const isAgent = (actor: string) => actor.startsWith(`${site}+`);
const planLines = [
  line("1", env.owner, "@board/gemini #plan do x"),
  line("2", gem, `${PLAN_HEADING}\n1. [claude] x\n2. [codex] Final review`, { gemini: "result" }),
];
const handoff = (id: string, by: string, text: string) => line(id, `${site}+${by}`, text);

test("only a flagged Gemini job gets the planner role, and only a handoff in a plan gets the worker role", () => {
  assert.match(ask("gemini", [planLines[0]]), /You are the planner/);
  assert.doesNotMatch(ask("gemini", [line("1", env.owner, "@board/gemini do x")]), /planner/); // plain tags keep working as before
  assert.doesNotMatch(ask("claude", [line("1", env.owner, "@board/claude #plan do x")]), /planner/); // a worker never plans, so plans can't nest
  assert.doesNotMatch(ask("claude", [line("1", env.owner, "do x")]), /hands you a step/);
  const planned = [...planLines, handoff("3", "gemini", `${T.claude} Step 1`)];
  assert.match(ask("claude", planned, "3"), /hands you a step/);
  assert.doesNotMatch(ask("codex", [line("1", env.owner, `${PLAN_HEADING} typed by hand`), line("2", env.owner, `${T.codex} Step 1`)], "2"), /hands you a step/); // only Gemini's own answer counts
});

test("an unrelated follow-up in a planned thread does not inherit the plan", () => {
  const thread = [...planLines, handoff("3", "gemini", `${T.claude} Step 1`), line("4", env.owner, "@board/claude also rename the button")];
  assert.equal(inPlan(thread, "3", isAgent), true);
  assert.equal(inPlan(thread, "4", isAgent), false); // a person's new ask
  assert.doesNotMatch(ask("claude", thread, "4"), /hands you a step/);
  assert.equal(inPlan([planLines[0], planLines[1].id ? { ...planLines[1], labels: {} } : planLines[1], handoff("3", "gemini", `${T.claude} Step 1`)], "3", isAgent), false);
  assert.equal(inPlan([line("1", env.owner, "no flag"), planLines[1], handoff("3", "gemini", `${T.claude} Step 1`)], "3", isAgent), false); // a plan nobody asked for
});

test("the planner names only enabled workers, writes owners without tags, and merges same-owner steps", () => {
  const only = prompt({ agent: AGENTS.gemini, channel: "inbox", thread: [planLines[0]], asked: "1", actors, env: { ...env, on: ["gemini", "claude"] } });
  assert.doesNotMatch(only, /codex for well-scoped/);
  assert.match(only, /bare name with no @/);
  assert.match(only, /Two steps in a row for the same owner are one step/);
  assert.match(only, /reviews its own change as the end of its last step/);
});

test("a worker never tags itself: the prompt hands on only to the other owner", () => {
  const text = ask("codex", [...planLines, handoff("3", "gemini", `${T.codex} Step 1`)], "3");
  assert.match(text, /never tag yourself/);
  assert.match(text, /written exactly as @\[vercel:project:prj_1:production\+claude\]/);
});

test("a stale handoff is refused in code, and the task stays open", () => {
  const thread = [...planLines, handoff("3", "gemini", `${T.claude} Step 1`), handoff("4", "claude", `${T.codex} Step 2`)];
  assert.equal(handoffProblem(thread, "4", isAgent), null);
  const stale = handoffProblem(thread, "3", isAgent);
  assert.ok(stale && stale.final === false);
  assert.equal(handoffProblem([planLines[0], line("2", env.owner, "hi")], "2", isAgent), null); // not a plan
});

test("a fourth round of review fixes is refused in code", () => {
  const thread = [...planLines, handoff("3", "gemini", `${T.claude} Step 1`), handoff("4", "claude", `${T.codex} Step 2`)];
  for (let round = 1; round <= MAX_REVIEW_ROUNDS + 1; round += 1) {
    thread.push(handoff(`f${round}`, "codex", `${T.claude} Fix round ${round}`));
    const problem = handoffProblem(thread, `f${round}`, isAgent);
    if (round <= MAX_REVIEW_ROUNDS) assert.equal(problem, null, `round ${round} runs`);
    else assert.ok(problem && problem.final === true && /rounds of review fixes/.test(problem.reason));
  }
});

test("an intake task is settled only by the answer that ends the plan", () => {
  assert.equal(plannedRoot(planLines[0]), true);
  assert.equal(plannedRoot(line("1", env.owner, "@board/gemini do x")), false);
  assert.equal(concludes(null, `${PLAN_HEADING}\n1. [claude] x\n${T.claude} Step 1`, isAgent), false); // the plan alone is not the result
  assert.equal(concludes(null, `Did it. ${T.codex} Step 2`, isAgent), false); // a step handed on
  assert.equal(concludes(null, "Sound. Nothing left.", isAgent), true); // the final review ends it
  assert.equal(concludes(null, "Need approval.\n\nAPPROVAL NEEDED: repo=a/b — push", isAgent), false); // the plan goes on after the owner decides
  assert.equal(concludes("It timed out.", null, isAgent), true); // a failure ends it
  assert.equal(concludes(null, null, isAgent), true);
  assert.ok(handsOff(`${T.codex} Fix round 2`, isAgent) && !handsOff("see Step 1 above", isAgent));
  assert.equal(handsOff("@board/claude Step 1", isAgent), false); // a plain handle starts no one, so it is no handoff
  assert.equal(concludes(null, "Done. @board/claude Step 2", isAgent), true); // and the task is not left open for a job that never starts
});

// The reply Gemini actually publishes: the plan and the tag for step 1 together.
const reply = line("2", gem, `${PLAN_HEADING}\n1. [claude] x\n2. [codex] Final review\n${T.claude} Step 1`, { gemini: "result" });

test("the first worker gets the plan role from the planner's own single reply", () => {
  const thread = [planLines[0], reply];
  assert.equal(inPlan(thread, "2", isAgent), true);
  assert.match(ask("claude", thread, "2"), /hands you a step/);
  assert.equal(handoffProblem(thread, "2", isAgent, (actor) => actor === `${site}+claude`), null);
  const wrong = handoffProblem(thread, "2", isAgent, (actor) => actor === `${site}+codex`); // codex was tagged by nobody
  assert.ok(wrong && wrong.final === false);
  assert.ok(ask("gemini", [planLines[0]]).includes(`claude is ${T.claude}`)); // full mentions: a plain handle starts no one
});

test("a handoff naming two agents, or none by full mention, is refused", () => {
  const two = [planLines[0], line("2", gem, `${PLAN_HEADING}\n1. [claude] x\n${T.claude} ${T.codex} Step 1`, { gemini: "result" })];
  const problem = handoffProblem(two, "2", isAgent, (actor) => actor === `${site}+claude`);
  assert.ok(problem && problem.final === false && /exactly one agent/.test(problem.reason));
  assert.equal(inPlan([planLines[0], line("2", gem, `${PLAN_HEADING}\n@board/claude Step 1`, { gemini: "result" })], "2", isAgent), false);
});

test("an unrelated follow-up neither takes the plan role nor settles the planned task", () => {
  const thread = [planLines[0], reply, line("3", env.owner, `${T.claude} also rename the button`), line("4", `${site}+claude`, "Renamed it.")];
  assert.equal(partOfPlan(thread, "1", isAgent), true); // the planner's own job
  assert.equal(partOfPlan(thread, "2", isAgent), true); // step 1
  assert.equal(partOfPlan(thread, "3", isAgent), false); // a person's follow-up in the planned thread
  assert.doesNotMatch(ask("claude", thread, "3"), /hands you a step/);
  const mid = [planLines[0], reply, line("3", `${site}+claude`, `Did it. ${T.codex} Step 2`)];
  assert.equal(partOfPlan(mid, "3", isAgent), true);
});

test("an approved step continues the plan, only while its request is the latest word", () => {
  const ask1 = line("3", `${site}+claude`, "Ready.\n\nAPPROVAL NEEDED: repo=a/b — push");
  const note = line("4", env.owner, "Approved **changes** access for claude");
  const thread = [planLines[0], reply, ask1, note];
  assert.equal(approvedStep(thread, "4", isAgent, true), true);
  assert.equal(partOfPlan(thread, "4", isAgent, true), true);
  assert.equal(approvedStep(thread, "4", isAgent, false), false); // no grant, no continuation
  assert.match(prompt({ agent: AGENTS.claude, channel: "inbox", thread, asked: "4", actors, env, grant: { repo: "a/b" } as never }), /owner's approval of the change your step asked for/);
  assert.equal(approvedStep([...thread.slice(0, 3), line("5", `${site}+codex`, `${T.codex} Step 3`), note], "4", isAgent, true), false); // the plan moved on
  assert.equal(advances(null, `${PLAN_HEADING}\n${T.claude} Step 1`, isAgent), true); // reported as progress, not finished
  assert.equal(advances(null, `${T.codex} Step 2\nAPPROVAL NEEDED: repo=a/b — push`, isAgent), false);
  assert.equal(advances(null, "All sound.", isAgent), false);
});

test("the total number of handoffs is capped in code, whatever the text says", () => {
  const thread = [planLines[0], reply];
  for (let n = 0; n < 16; n += 1) thread.push(handoff(`h${n}`, n % 2 ? "codex" : "claude", `${n % 2 ? T.claude : T.codex} Step ${n + 2}`));
  const last = thread[thread.length - 1].id;
  const problem = handoffProblem(thread, last, isAgent, () => true);
  assert.ok(problem && problem.final === true);
});

test("the planner prompt names both workers by bare name, so the plan itself tags no one", () => {
  const text = ask("gemini", [line("1", env.owner, "@board/gemini #plan do x")]);
  assert.match(text, /claude for work that needs care.*codex for well-scoped/);
  assert.doesNotMatch(text.split("Thread, oldest first")[0].split("planner for this thread")[1], /@board\/(claude|codex) /); // no tag inside the plan rules
});

test("a plan or handed-on step is reported to the caller as progress, a final answer as finished", async () => {
  const { intakeReport } = await import("../lib/intake.ts");
  const job = { agent: "gemini" as const, thread: "t", channel: "c", asked: "a" };
  assert.equal(intakeReport(job, null, `${PLAN_HEADING}\n${T.claude} Step 1`, new Date(0), null, () => null, false).event, "job.progress");
  assert.equal(intakeReport(job, null, "All sound.", new Date(0)).event, "job.finished");
});
