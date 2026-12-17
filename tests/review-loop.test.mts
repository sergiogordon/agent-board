import test from "node:test";
import assert from "node:assert/strict";
import { dispatchReview, planReview, HARD_LIMIT, managed } from "../lib/review-loop.ts";
import { type Line, type Env, shouldRun } from "../lib/agents.ts";
import { intakeReport } from "../lib/intake.ts";

const site = "vercel:project:p:production";
const env: Env = { owner: "owner", project: "p", environment: "production", on: ["claude", "codex"] };
function line(id: string, text: string, profile = "", labels: Record<string,string> = {}): Line {
  return { id, text, by: { actor: profile ? site+"+"+profile : "owner" }, labels, author: null, createdAt: "" };
}
const original = [
  line("root", "Build this"),
  line("code", "Review PR #19 branch feat/x head abc1234", "claude", { claude: "result" }),
  line("ask", "Review PR #19", "grok", { intake: "grok" }),
];
const block = "**BLOCK** at abc1234\n- Reject stale writes";
function step(thread = original, answer = block, max = "3", asked = thread.at(-1)!) {
  const agent = asked.labels?.review_role === "fix" ? "claude" : "codex";
  const result = line("result"+asked.id, answer, agent, { [agent]: "result" });
  return planReview({ thread: [...thread, result], agent, asked: asked.id, answer, result: result.id, env, profile: "grok", max });
}
function advance(thread: Line[], answer: string, max = "3") {
  const next = step(thread, answer, max).job!;
  assert.ok(next);
  const agent = next.labels.review_role === "review" ? "claude" : "codex";
  const result = line(next.labels.review_for, answer, agent, { [agent]: "result" });
  return [...thread, result, line("job"+thread.length, next.text, "grok", next.labels)];
}
test("BLOCK routes findings to the coder, fix returns the new head to the reviewer", () => {
  const fix = advance(original, block+" @[vercel:project:p:production+codex]");
  const ask = fix.at(-1)!;
  assert.deepEqual(shouldRun(ask, env), ["claude"]);
  for (const fact of ["PR #19", "feat/x", "abc1234", "Reject stale writes"]) assert.ok(ask.text.includes(fact));
  assert.equal(ask.labels?.intake, "grok");
  const review = advance(fix, "Fixed at def5678");
  assert.deepEqual(shouldRun(review.at(-1)!, env), ["codex"]);
  assert.match(review.at(-1)!.text, /def5678/);
  assert.match(step(review, "PASS").reason!, /merge/i);
});
test("repeated delivery reuses one board key and recognizes an accepted job", () => {
  assert.equal(step().job!.id, step().job!.id);
  const retry = step(advance(original, block), block, "3", original.at(-1));
  assert.equal(retry.job, undefined);
  assert.deepEqual(retry.followUp, ["claude"]);
});
test("same finding after three fixes escalates even across SHA and list changes", () => {
  let thread = original;
  for (let i=0; i<3; i++) thread = advance(advance(thread, block), "Fixed at def5678");
  assert.match(step(thread, "BLOCK at def5678\n1. Reject stale writes\n2. Another bug").reason!, /recurr/i);
  assert.ok(step(thread, "BLOCK\n- A different issue").job);
  assert.match(step(thread, block, "1").reason!, /recurr/i);
});
test("hard limit holds with new findings and huge config", () => {
  let thread = original;
  for(let i=0;i<HARD_LIMIT;i++) thread = advance(advance(thread, "BLOCK\n- bug "+i, "999"), "Fixed");
  assert.match(step(thread, "BLOCK\n- final issue", "999").reason!, /limit/i);
});
test("approval and decisions override continuation, including in fix answers", () => {
  for (const marker of ["NEEDS HUMAN", "NEEDS DECISION", "APPROVAL NEEDED: repo=a/b — push"]) {
    for (const thread of [original, advance(original, block)]) {
      const plan = step(thread, block+"\n"+marker);
      assert.ok(plan.reason);
      assert.equal(plan.job, undefined);
    }
  }
});
test("a person's stop between rounds wins, an agent's stop does not", () => {
  const fix = advance(original, block);
  const ask = fix.at(-1)!;
  assert.ok(step([...fix,line("x","stop","claude")], "Fixed","3",ask).job);
  assert.match(step([...fix,line("x","stop")], "Fixed","3",ask).reason!, /stop/i);
});
test("quoted verdicts stay inert and only accepted jobs are intermediate", () => {
  assert.equal(managed("> BLOCK\n\nExample"),false);
  const job = {agent:"codex" as const, thread:"root", asked:"ask", channel:"inbox"};
  const body = intakeReport(job,null,block,new Date(),null,undefined,step());
  assert.equal(body.final,false);
  assert.deepEqual(body.followUp,["claude"]);
  assert.equal(intakeReport(job,null,"PASS",new Date(),null,undefined,step(original,"PASS")).final,true);
});

test("a direct review request may name the coder and only use valid board labels", () => {
  const request = line("root", "Review PR #9\nCoder: claude\nRepository: org/repo");
  const job = step([request]).job!;
  assert.deepEqual(shouldRun(line("job", job.text, "grok"), env), ["claude"]);
  assert.match(job.text, /^Repository: org\/repo$/m);
  for (const [key, value] of Object.entries(job.labels)) {
    assert.match(key, /^[a-z0-9][a-z0-9_.-]{0,63}$/);
    assert.ok(value.length <= 256);
  }
  assert.equal(step([line("root","review this")]).job, undefined);
});

test("dispatch uses the latest message as a precondition and never reports an unaccepted job", async () => {
  const plan = step();
  const reject = async () => { throw new Error("newer_message"); };
  await assert.rejects(dispatchReview(plan,"result","latest",reject,reject), /newer_message/);
  const progress = await dispatchReview(plan,"result","latest",async message => {
    assert.equal(message.after,"latest");
    assert.equal(message.id,plan.job!.id);
  },reject);
  assert.deepEqual(progress.followUp,["claude"]);
  const pass = step(original,"PASS");
  const done = await dispatchReview(pass,"result","latest",reject,async message => {
    assert.equal(message.text,pass.reason);
    assert.match(message.id,/result/);
  });
  assert.deepEqual(done.followUp,[]);
});

test("a late approval stays actionable and does not wake a reviewer", () => {
  const answer = "Fixed. "+"x".repeat(10000)+"\nAPPROVAL NEEDED: repo=o/r — push";
  const plan = step(advance(original,block),answer);
  const body = intakeReport({ agent:"claude",thread:"root",asked:"fix",channel:"inbox" },null,answer,new Date(),"result",undefined,plan);
  assert.equal(body.final,true);
  assert.equal(body.approval?.id,"result");
  assert.match(body.reviewReason!, /approval/i);
  assert.equal(plan.job,undefined);
});

test("a later BLOCK without a SHA carries the most recent fix revision", () => {
  const review = advance(advance(original,block), "Fixed at def5678");
  assert.match(step(review,"BLOCK\n- Guard another path").job!.text,/def5678/);
});

test("same-agent coding and independent review can alternate via the dispatcher", () => {
  const request = line("req","Review PR #8\nCoder: codex");
  const fix = step([request]).job!;
  assert.deepEqual(shouldRun(line("fix",fix.text,"grok"),env),["codex"]);
  assert.equal(fix.labels.review_reviewer,"codex");
});

test("code samples do not signal decisions or verdicts", () => {
  assert.equal(managed("```\nBLOCK\nNEEDS HUMAN\n```\nExample"),false);
  assert.equal(managed("How to use `NEEDS HUMAN`."),false);
});
