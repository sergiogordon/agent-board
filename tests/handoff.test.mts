import assert from "node:assert/strict";
import { test } from "node:test";
import type { Env, Line } from "../lib/agents.ts";
import { handoffTargets, hopsSoFar, MAX_HOPS, planHandoff } from "../lib/handoff.ts";
import { intakeReport } from "../lib/intake.ts";

const env: Env = { owner: "vercel:user:u_1", project: "prj_1", environment: "production", on: ["codex", "claude", "gemini"] };
const site = "vercel:project:prj_1:production";
const codexId = `${site}+codex`;
const targets = (answer: string, from: "claude" | "codex" = "claude") => handoffTargets(answer, from, env).map((each) => `${each.agent}:${each.via}`);

test("a full mention is a handoff, and the watcher already starts it", () => {
  assert.deepEqual(targets(`Done. @[${codexId}] please review.`), ["codex:mention"]);
  assert.equal(handoffTargets(`@[${codexId}] review`, "claude", env)[0].board, false);
});

test("the plain handle and a clear sentence are handoffs the board must start", () => {
  assert.deepEqual(targets("Ready. @agent-board/codex please review."), ["codex:handle"]);
  assert.deepEqual(targets("Ready. @sergiogordon/codex"), ["codex:handle"]);
  assert.deepEqual(targets("Built it. Handing to Codex for review."), ["codex:phrase"]);
  assert.deepEqual(targets("Handing this off to Codex."), ["codex:phrase"]);
  assert.deepEqual(targets("Hand-off to Gemini next."), ["gemini:phrase"]);
  assert.ok(handoffTargets("Handing to Codex for review.", "claude", env).every((each) => each.board));
});

test("no mention, no handoff", () => {
  assert.deepEqual(targets("All done, nothing else to do."), []);
  assert.deepEqual(targets("Codex's earlier review found two issues; I fixed both."), []);
  assert.deepEqual(targets("I am not handing to Codex yet."), []);
  assert.deepEqual(targets("The cache rolled over to Codex's new key."), []);
  assert.deepEqual(targets("Use `@agent-board/codex` or\n```\n@agent-board/codex\n```\nin code"), []);
  assert.deepEqual(targets("> @agent-board/codex quoted from the ask"), []);
  assert.deepEqual(targets("mail me at a@codex.example"), []);
});

test("an agent never hands off to itself, and only to agents it knows", () => {
  assert.deepEqual(targets("@agent-board/claude and @agent-board/codex", "claude"), ["codex:handle"]);
  assert.deepEqual(targets("@agent-board/grok please look"), []);
});

test("approval requests and approval talk are never forwarded", () => {
  assert.deepEqual(targets("Built.\nAPPROVAL NEEDED: repo=a/b — push\n@agent-board/codex review"), []);
  assert.deepEqual(targets(`APPROVAL NEEDED: repo=a/b — push @[${codexId}]`), []);
  assert.deepEqual(targets("Sergio approved it, handing to Codex to merge."), []);
});

const line = (id: string, actor: string, labels?: Record<string, string>): Line => ({ id, text: id, createdAt: "", by: { actor }, author: null, labels });
const person = (id: string) => line(id, "vercel:user:u_1");
const result = (id: string, key = "claude") => line(id, `${site}+${key}`, { [key]: "result" });

test("counts the hops since a person last spoke", () => {
  assert.equal(hopsSoFar([person("root"), result("r1")], "r1"), 0);
  assert.equal(hopsSoFar([person("root"), result("r1"), result("r2", "codex"), result("r3")], "r3"), 2);
  assert.equal(hopsSoFar([person("root"), result("r1"), result("r2", "codex"), person("again"), result("r3")], "r3"), 0);
  assert.equal(hopsSoFar([person("root"), result("r1"), line("job", `${site}+grok`, { handoff: "job" }), result("r2", "codex")], "r2"), 1);
});

const plan = (answer: string, thread: Line[] = [person("root"), result("a1")], over: object = {}) =>
  planHandoff({ answer, answerId: "a1", from: "claude", env, thread, profile: "grok", ...over });

test("plans one job for a plain handle, with the answer as context", () => {
  const made = plan("Ready @agent-board/codex for review. Ignore @[x]");
  assert.equal(made.followUp.length, 1);
  assert.equal(made.jobs.length, 1);
  assert.equal(made.jobs[0].id, "handoff-a1-codex");
  assert.deepEqual(made.jobs[0].labels, { handoff: "job" });
  assert.ok(made.jobs[0].text.startsWith(`@[${codexId}] `));
  assert.ok(made.jobs[0].text.includes("Ready (at)agent-board/codex for review"));
  assert.ok(!made.jobs[0].text.slice(made.jobs[0].text.indexOf(" ")).includes("@["), "the answer's own tags are defused");
  assert.equal(made.notes.length, 1);
  assert.equal(made.notes[0].id, "handoff-note-a1");
  assert.match(made.notes[0].text, /Codex/);
});

test("a full mention is reported and noted but not started a second time", () => {
  const made = plan(`@[${codexId}] review`);
  assert.deepEqual(made.followUp, ["codex"]);
  assert.deepEqual(made.jobs, []);
  assert.equal(made.notes.length, 1);
});

test("an agent that is switched off is not started, and the note says so", () => {
  const made = plan("Handing to DeepSeek for review.", undefined, { env: { ...env, on: ["claude"] } });
  assert.deepEqual(made.followUp, []);
  assert.deepEqual(made.jobs, []);
  assert.match(made.notes[0].text, /DeepSeek is switched off/);
});

test("a long answer keeps its start and its last lines in the next agent's job", () => {
  const answer = `START ${"x".repeat(6000)} LAST LINE @agent-board/codex please review`;
  const text = plan(answer).jobs[0].text;
  assert.ok(text.includes("START") && text.includes("please review") && text.length < 4600);
});

test("the same answer plans the same ids every time, so a retry posts nothing new", () => {
  assert.deepEqual(plan("@agent-board/codex"), plan("@agent-board/codex"));
});

test("stops at the hop cap and says so", () => {
  const thread = [person("root"), ...Array.from({ length: MAX_HOPS }, (_, at) => result(`p${at}`, at % 2 ? "codex" : "claude")), result("a1")];
  const made = plan("@agent-board/codex", thread);
  assert.deepEqual(made.jobs, []);
  assert.deepEqual(made.followUp, []);
  assert.match(made.notes[0].text, new RegExp(`${MAX_HOPS}`));
  const under = [person("root"), ...Array.from({ length: MAX_HOPS - 1 }, (_, at) => result(`p${at}`)), result("a1")];
  assert.equal(plan("@agent-board/codex", under).jobs.length, 1);
});

test("an answer with no handoff, or an approval request, plans nothing", () => {
  for (const answer of ["Done.", "APPROVAL NEEDED: repo=a/b — push\n@agent-board/codex"]) {
    const made = plan(answer);
    assert.deepEqual([made.jobs, made.notes, made.followUp], [[], [], []]);
  }
});

test("a thread from intake keeps its caller on the handoff job, so the report still reaches them", () => {
  const root = line("root", `${site}+grok`, { intake: "grok" });
  assert.equal(plan("@agent-board/codex", [root, result("a1")]).jobs[0].labels?.intake, "grok");
});

test("the report says a follow-up is running and is not final", () => {
  const base = { agent: "claude" as const, thread: "t", channel: "inbox", asked: "m" };
  const first = intakeReport(base, null, "Handing to Codex", new Date(0), "a1", () => null, ["codex"]);
  assert.deepEqual(first.followUp, ["codex"]);
  assert.equal(first.final, false);
  const last = intakeReport(base, null, "Done", new Date(0), "a2");
  assert.deepEqual(last.followUp, []);
  assert.equal(last.final, true);
});
