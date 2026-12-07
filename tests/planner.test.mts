import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS, type Env, type Line, prompt } from "../lib/agents.ts";
import { intakeText, readIntake } from "../lib/intake.ts";
import { MAX_REVIEW_ROUNDS, PLAN_HEADING, concludes, flagged, handoffProblem, handsOff, inPlan, planFirst, plannedRoot } from "../lib/planner.ts";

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
  const planned = [...planLines, handoff("3", "gemini", "@board/claude Step 1")];
  assert.match(ask("claude", planned, "3"), /hands you a step/);
  assert.doesNotMatch(ask("codex", [line("1", env.owner, `${PLAN_HEADING} typed by hand`), line("2", env.owner, "@board/codex Step 1")], "2"), /hands you a step/); // only Gemini's own answer counts
});

test("an unrelated follow-up in a planned thread does not inherit the plan", () => {
  const thread = [...planLines, handoff("3", "gemini", "@board/claude Step 1"), line("4", env.owner, "@board/claude also rename the button")];
  assert.equal(inPlan(thread, "3", isAgent), true);
  assert.equal(inPlan(thread, "4", isAgent), false); // a person's new ask
  assert.doesNotMatch(ask("claude", thread, "4"), /hands you a step/);
  assert.equal(inPlan([planLines[0], planLines[1].id ? { ...planLines[1], labels: {} } : planLines[1], handoff("3", "gemini", "@board/claude Step 1")], "3", isAgent), false);
  assert.equal(inPlan([line("1", env.owner, "no flag"), planLines[1], handoff("3", "gemini", "@board/claude Step 1")], "3", isAgent), false); // a plan nobody asked for
});

test("the planner names only enabled workers, writes owners without tags, and merges same-owner steps", () => {
  const only = prompt({ agent: AGENTS.gemini, channel: "inbox", thread: [planLines[0]], asked: "1", actors, env: { ...env, on: ["gemini", "claude"] } });
  assert.doesNotMatch(only, /codex for well-scoped/);
  assert.match(only, /bare name with no @/);
  assert.match(only, /Two steps in a row for the same owner are one step/);
  assert.match(only, /reviews its own change as the end of its last step/);
});

test("a worker never tags itself: the prompt hands on only to the other owner", () => {
  const text = ask("codex", [...planLines, handoff("3", "gemini", "@board/codex Step 1")], "3");
  assert.match(text, /never tag yourself/);
  assert.match(text, /@board\/claude if it is theirs/);
});

test("a stale handoff is refused in code, and the task stays open", () => {
  const thread = [...planLines, handoff("3", "gemini", "@board/claude Step 1"), handoff("4", "claude", "@board/codex Step 2")];
  assert.equal(handoffProblem(thread, "4", isAgent), null);
  const stale = handoffProblem(thread, "3", isAgent);
  assert.ok(stale && stale.final === false);
  assert.equal(handoffProblem([planLines[0], line("2", env.owner, "hi")], "2", isAgent), null); // not a plan
});

test("a fourth round of review fixes is refused in code", () => {
  const thread = [...planLines, handoff("3", "gemini", "@board/claude Step 1"), handoff("4", "claude", "@board/codex Step 2")];
  for (let round = 1; round <= MAX_REVIEW_ROUNDS + 1; round += 1) {
    thread.push(handoff(`f${round}`, "codex", `@board/claude Fix round ${round}`));
    const problem = handoffProblem(thread, `f${round}`, isAgent);
    if (round <= MAX_REVIEW_ROUNDS) assert.equal(problem, null, `round ${round} runs`);
    else assert.ok(problem && problem.final === true && /rounds of review fixes/.test(problem.reason));
  }
});

test("an intake task is settled only by the answer that ends the plan", () => {
  assert.equal(plannedRoot(planLines[0]), true);
  assert.equal(plannedRoot(line("1", env.owner, "@board/gemini do x")), false);
  assert.equal(concludes(null, `${PLAN_HEADING}\n1. [claude] x\n@board/claude Step 1`), false); // the plan alone is not the result
  assert.equal(concludes(null, "Did it. @board/codex Step 2"), false); // a step handed on
  assert.equal(concludes(null, "Sound. Nothing left."), true); // the final review ends it
  assert.equal(concludes(null, "Need approval.\n\nAPPROVAL NEEDED: repo=a/b — push"), false); // the plan goes on after the owner decides
  assert.equal(concludes("It timed out.", null), true); // a failure ends it
  assert.equal(concludes(null, null), true);
  assert.ok(handsOff("@board/codex Fix round 2") && !handsOff("see Step 1 above"));
});

test("the planner prompt names both workers by bare name, so the plan itself tags no one", () => {
  const text = ask("gemini", [line("1", env.owner, "@board/gemini #plan do x")]);
  assert.match(text, /claude for work that needs care.*codex for well-scoped/);
  assert.doesNotMatch(text.split("Thread, oldest first")[0].split("planner for this thread")[1], /@board\/(claude|codex) /); // no tag inside the plan rules
});
