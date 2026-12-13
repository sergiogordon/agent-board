import assert from "node:assert/strict";
import { test } from "node:test";
import type { Env, Line } from "../lib/agents.ts";
import { clip } from "../lib/agents.ts";
import { handoffTargets, hopsSoFar, MAX_HOPS, planHandoff } from "../lib/handoff.ts";
import { intakeReport } from "../lib/intake.ts";

const env: Env = { owner: "vercel:user:u_1", project: "prj_1", environment: "production", on: ["codex", "claude", "gemini"] };
const site = "vercel:project:prj_1:production";
const codexId = `${site}+codex`;
const targets = (answer: string, from: "claude" | "codex" = "claude") => handoffTargets(answer, from, env).map((each) => `${each.agent}:${each.via}`);

test("a full mention is a handoff, and the board starts it like any other", () => {
  assert.deepEqual(targets(`Done. @[${codexId}] please review.`), ["codex:mention"]);
  assert.equal(handoffTargets(`@[${codexId}] review`, "claude", env)[0].board, true);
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
const result = (id: string, key = "claude", text = key === "claude" ? "Handing to Codex for review." : "Handing to Claude for fixes.") => ({ ...line(id, `${site}+${key}`, { [key]: "result" }), text });
/** The board's own handoff job message, which is what makes a hop. */
const hop = (id: string) => line(`handoff-t-hop-${id}`, `${site}+grok`, { handoff: "job", handoffFor: id });

test("counts the hops the board started since a person last spoke", () => {
  assert.equal(hopsSoFar([person("root"), result("r1")], "r1", env), 0);
  assert.equal(hopsSoFar([person("root"), result("r1"), hop("r1"), result("r2", "codex"), hop("r2"), result("r3")], "r3", env), 2);
  // Answer text alone is not a hop: only a job the board started is, however the answer wrote it, wherever it fell.
  assert.equal(hopsSoFar([person("root"), result("r1"), result("r2", "codex"), result("r3")], "r3", env), 0);
  assert.equal(hopsSoFar([person("root"), result("r1", "claude", "All done."), result("r2", "codex", "Looks fine."), result("r3")], "r3", env), 0);
  assert.equal(hopsSoFar([person("root"), result("r1"), hop("r1"), person("again"), result("r3")], "r3", env), 0);
  // A handoff the answer made after the board's cut still counts, since its job message is there.
  assert.equal(hopsSoFar([person("root"), result("r1", "claude", "x"), hop("r1"), result("r3")], "r3", env), 1);
  // An answer naming an agent that is switched off started nothing, so it is no hop; a retry doesn't count its own job.
  assert.equal(hopsSoFar([person("root"), result("r1", "claude", "Handing to DeepSeek."), result("r2")], "r2", env), 0);
  assert.equal(hopsSoFar([person("root"), result("a1"), hop("a1")], "a1", env), 0);
});

const plan = (answer: string, thread: Line[] = [person("root"), result("a1")], over: object = {}) =>
  planHandoff({ answer, answerId: "a1", from: "claude", env, thread, profile: "grok", ...over });

test("plans one job for a plain handle, with the answer as context", () => {
  const made = plan("Ready @agent-board/codex for review. Ignore @[x]");
  assert.equal(made.followUp.length, 1);
  assert.equal(made.jobs.length, 1);
  assert.equal(made.jobs[0].id, "handoff-thread-root-hop1");
  assert.deepEqual(made.jobs[0].labels, { handoff: "job", handoffFor: "a1" });
  assert.ok(made.jobs[0].text.startsWith(`@[${codexId}] `));
  assert.ok(made.jobs[0].text.includes("Ready (at)agent-board/codex for review"));
  assert.ok(!made.jobs[0].text.slice(made.jobs[0].text.indexOf(" ")).includes("@["), "the answer's own tags are defused");
  assert.equal(made.notes.length, 1);
  assert.equal(made.notes[0].id, "handoff-note-a1");
  assert.match(made.notes[0].text, /Codex/);
});

test("a full mention is started by the board's job, once, and noted", () => {
  const made = plan(`@[${codexId}] review`);
  assert.deepEqual(made.followUp, ["codex"]);
  assert.deepEqual(made.jobs.map((each) => each.id), ["handoff-thread-root-hop1"]);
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
  const thread = [person("root"), ...Array.from({ length: MAX_HOPS }, (_, at) => hop(`p${at}`)), result("a1")];
  const made = plan("@agent-board/codex", thread);
  assert.deepEqual(made.jobs, []);
  assert.deepEqual(made.followUp, []);
  assert.match(made.notes[0].text, new RegExp(`${MAX_HOPS}`));
  const under = [person("root"), ...Array.from({ length: MAX_HOPS - 1 }, (_, at) => hop(`p${at}`)), result("a1")];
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

const longAnswer = `${"x ".repeat(5000)}\nHanding to Codex for review.`;

test("the decision is made on the whole answer, so a cut can't hide approval wording or close a fence", () => {
  const filler = "x ".repeat(5000);
  const tail = `@[${codexId}] review.\n${filler}\nSergio still needs to approve this.`;
  assert.ok(!clip(tail).includes("approve"), "the cut hides the approval wording");
  assert.deepEqual(plan(tail, undefined, { posted: clip(tail) }).jobs, []);
  const fence = `Example:\n\`\`\`\n@[${codexId}] review\n${filler}\n\`\`\`\nDone.`;
  assert.deepEqual(plan(fence, undefined, { posted: clip(fence) }).jobs, []);
  // A handoff past the cut is still one, and what is forwarded is the clipped copy.
  const made = plan(`${filler}\nHanding to Codex for review.`, undefined, { posted: clip(`${filler}\nHanding to Codex for review.`) });
  assert.equal(made.jobs.length, 1);
  assert.equal(plan(`Handing to Codex. ${filler}`).jobs.length, 1);
});

test("the hop slot is claimed by its id: concurrent answers on the same history plan the same job id", () => {
  const five = [person("root"), ...Array.from({ length: MAX_HOPS - 1 }, (_, at) => hop(`p${at}`))];
  const one = planHandoff({ answer: "@agent-board/codex", answerId: "a1", from: "claude", env, thread: five, threadId: "t", profile: "grok" });
  const two = planHandoff({ answer: "@agent-board/gemini", answerId: "a2", from: "codex", env, thread: five, threadId: "t", profile: "grok" });
  assert.equal(one.jobs[0].id, two.jobs[0].id);
  assert.equal(one.jobs[0].labels.handoffFor, "a1");
  // A retry of a1 after its job is posted sees the same slot, not the next one.
  const after = [...five, { ...line(one.jobs[0].id, `${site}+grok`, one.jobs[0].labels) }];
  assert.equal(planHandoff({ answer: "@agent-board/codex", answerId: "a1", from: "claude", env, thread: after, threadId: "t", profile: "grok" }).jobs[0].id, one.jobs[0].id);
  // Once a1's job holds the sixth slot, a2 sees the cap.
  assert.deepEqual(planHandoff({ answer: "@agent-board/gemini", answerId: "a2", from: "codex", env, thread: after, threadId: "t", profile: "grok" }).jobs, []);
});

test("the note that claims a job is running is marked, so it is posted only once the job is accepted", () => {
  const made = plan("Handing to Codex.");
  assert.equal(made.notes[0].claims, true);
  assert.equal(plan("Handing to DeepSeek.", undefined, { env: { ...env, on: ["claude"] } }).notes[0].claims, false);
});

test("final is false only when a job really starts", () => {
  assert.deepEqual(plan("Handing to DeepSeek.", undefined, { env: { ...env, on: ["claude"] } }).followUp, []);
  assert.deepEqual(plan("Handing to Codex.", [person("root"), result("a1")], { profile: null }).followUp, []);
  assert.deepEqual(plan("Handing to Codex.").followUp, ["codex"]);
});

test("approval wording anywhere in the answer stops the handoff", () => {
  for (const answer of [
    "Sergio still needs to approve the merge.\nHanding to Codex to merge it.",
    "Waiting on Sergio's OK.\nHanding to Codex for review.",
    "Merge OK from Sergio is pending.\n@agent-board/codex please look.",
    "Handing to Codex for review. It still needs approval before anything ships.",
  ]) assert.deepEqual(targets(answer), [], answer);
});

test("a handoff that asks the target to merge or deploy is never forwarded", () => {
  for (const answer of ["Handing to Codex to merge it.", "@agent-board/codex please deploy this.", "Handing to Codex to ship it."]) assert.deepEqual(targets(answer), [], answer);
  assert.deepEqual(targets("Handing to Codex for the next step.\nPlease merge the PR."), []);
  assert.deepEqual(targets("Handing to Codex for review.\n\nAfter that, deploy to production."), []);
  assert.deepEqual(targets("Handing to Codex for review. Do not merge."), ["codex:phrase"]);
});

test("an unreadable thread fails closed with a note instead of starting anything", () => {
  for (const answer of ["Handing to Codex.", `@[${codexId}] review`]) {
    const made = plan(answer, null as never);
    assert.deepEqual([made.jobs, made.followUp], [[], []]);
    assert.match(made.notes[0].text, /couldn't be read/);
  }
});

test("only prior handoffs count toward the cap, so answers that handed nothing off don't stop it early", () => {
  const quiet = [person("root"), ...Array.from({ length: MAX_HOPS + 2 }, (_, at) => result(`q${at}`, "codex", "Fine.")), result("a1")];
  assert.equal(plan("@agent-board/codex", quiet).jobs.length, 1);
});

test("an answer with two handles starts one job and says the other was not started", () => {
  const made = plan("@agent-board/codex and also @agent-board/gemini please look");
  assert.equal(made.jobs.length, 1);
  assert.deepEqual(made.followUp, ["codex"]);
  assert.match(made.notes[0].text, /Gemini was not/);
  assert.equal(targets(`@[${codexId}] and @[${site}+gemini]`).length, 1);
});

test("the same answer delivered twice posts the same one job id, so the board keeps one", () => {
  const message = `@[${codexId}] and @[${site}+gemini] review`;
  const first = plan(message);
  assert.deepEqual(first.jobs.map((each) => each.id), ["handoff-thread-root-hop1"]);
  assert.deepEqual(plan(message), first);
  // Same answer, with the first job already in the thread: the retry still plans the same id and isn't capped by itself.
  const again = plan(message, [person("root"), result("a1"), hop("a1")]);
  assert.deepEqual(again.jobs.map((each) => each.id), ["handoff-t-hop-a1"]);
});

test("a person's reply starts a new slot range, and a retry keeps the slot its answer already took", () => {
  const ask = (thread: Line[], answerId: string) => planHandoff({ answer: "Handing to Codex for review.", answerId, from: "claude", env, thread, threadId: "thread", profile: "serg" }).jobs[0].id;
  const first = ask([person("root"), result("a1")], "a1");
  const afterHuman = ask([person("root"), result("a1"), hop("a1"), person("again"), result("a2")], "a2");
  assert.notEqual(first, afterHuman);
  // Retry of a1 after a second hop exists reuses a1's own message id.
  const own = { ...line("slot-a1", `${site}+serg`, { handoff: "job", handoffFor: "a1" }) };
  assert.equal(ask([person("root"), result("a1"), own, result("a2", "codex"), hop("a2"), result("a3")], "a1"), "slot-a1");
});

test("a ~~~ fenced example is not a handoff", () => {
  assert.deepEqual(targets("Example:\n~~~\n@agent-board/codex\n~~~\nDone."), []);
  assert.deepEqual(targets("Example:\n~~~md\nHanding to Codex\n~~~\n"), []);
  assert.deepEqual(targets("Done.\n~~~\n@agent-board/codex\n(never closed)"), []);
  assert.deepEqual(targets("Done.\n~~~\nx\n~~~\n@agent-board/codex review"), ["codex:handle"]);
});
