import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENTS, type Env, type Line, prompt } from "../lib/agents.ts";
import { intakeText, readIntake } from "../lib/intake.ts";
import { PLAN_HEADING, flagged, planFirst } from "../lib/planner.ts";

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

test("only a flagged Gemini job gets the planner role, and only a planned thread gets the worker role", () => {
  const flaggedAsk = line("1", env.owner, "@board/gemini #plan do x");
  assert.match(ask("gemini", [flaggedAsk]), /You are the planner/);
  assert.doesNotMatch(ask("gemini", [line("1", env.owner, "@board/gemini do x")]), /planner/); // plain tags keep working as before
  assert.doesNotMatch(ask("claude", [line("1", env.owner, "@board/claude #plan do x")]), /planner/); // a worker never plans, so plans can't nest
  assert.doesNotMatch(ask("claude", [line("1", env.owner, "do x")]), /This thread has a plan/);
  const planned = [flaggedAsk, line("2", `${site}+gemini`, `${PLAN_HEADING}\n1. [@board/codex] x`, { gemini: "result" }), line("3", `${site}+gemini`, "@board/codex Step 1")];
  assert.match(ask("codex", planned, "3"), /This thread has a plan/);
  assert.doesNotMatch(ask("codex", [line("1", env.owner, `${PLAN_HEADING} typed by hand`)]), /This thread has a plan/); // only Gemini's own answer counts
});

test("the planner prompt names the real handles, since a made-up one tags no one", () => {
  const text = ask("gemini", [line("1", env.owner, "@board/gemini #plan do x")]);
  assert.match(text, /Owner is @board\/claude .* @board\/codex/);
});
