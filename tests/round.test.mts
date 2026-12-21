import assert from "node:assert/strict";
import { test } from "node:test";
import { intakeReport } from "../lib/intake.ts";
import { news, roundLabel, reuseRound, stillOpen } from "../lib/round.ts";
import type { Line } from "../lib/agents.ts";

const job = { agent: "codex" as const, thread: "t", channel: "inbox", asked: "j" };
const ask = "APPROVAL NEEDED: repo=o/r branch=fix/a — push and update PR";
const block = "BLOCK for PR #2 at abc1234\nFinding: wrong total";
test("delivery excludes progress, handbacks, examples and ordinary blocks", () => {
  for (const answer of ["Local commit abc1234", "Tests PASS", "PASS tests/test.ts", "Fixed at abc1234\n@reviewer please review", block, "PR #2 is not ready to merge", "> PASS", "```\nPASS\n```", "PASS 12 tests", "BLOCK\n@coder please fix"]) {
    assert.equal(news(intakeReport(job, null, answer)), false, answer);
  }
});
test("failure wins even with partial output, approval keeps its link, finals report", () => {
  for (const answer of [null, "Fixed at abc1234"]) {
    const failed = intakeReport(job, "Stopped at the limit.", answer);
    assert.ok(news(failed));
    assert.equal(failed.note, "Stopped at the limit.");
  }
  const approval = intakeReport(job, null, block + "\n" + ask, new Date(), "answer", () => "link");
  assert.ok(news(approval));
  assert.equal(approval.approval?.link, "link");
  for (const text of ["PASS", "**PASS** for PR #2 at abc1234", "Verdict: PASS", "BLOCK — NEEDS HUMAN", "NEEDS DECISION", "PR #2 is ready to merge.", "BLOCK: same finding after the round limit"]) assert.ok(news(intakeReport(job, null, text)), text);
});
test("same finding beyond the limit escalates, different findings or a finished review reset it", () => {
  const report = intakeReport(job, null, block.replace(" at abc1234", ""));
  const prior = block.replace(" at abc1234", "");
  assert.ok(news(report, [prior, prior, prior]));
  assert.ok(!news(report, [prior, prior, prior + " elsewhere"]));
  assert.ok(!news(report, [prior, prior, prior, "PASS"]));
});
const secret = "test-secret";
const grant = { level: "changes" as const, plan: "branch=fix/a — push and update PR", repo: "o/r", repoId: "42", round: { branch: "fix/a", asked: "a" } };
const line = (id: string, text: string, labels: Record<string,string> = {}): Line => ({ id, text, labels, createdAt: new Date().toISOString(), by: { actor: "site" }, author: null });
const approved = line("a", ask, { approval: "given", round: roundLabel(grant, "t", "codex", secret)! });
const next = line("j", "continue");
const reuse = (lines: Line[], thread = "t", agent = "codex") => reuseRound(lines, { id: job.asked, thread, agent }, secret);
test("only the same agent and thread reuse a bound changes grant, never after a verdict", () => {
  const lines = [approved, next];
  assert.deepEqual(reuse(lines), grant);
  assert.equal(reuse(lines, "other"), undefined);
  assert.equal(reuse(lines, "t", "claude"), undefined);
  assert.equal(reuse([next, approved]), undefined);
  for (const text of ["BLOCK at abc1234", "**Verdict: BLOCK**", "PASS", "NEEDS HUMAN", "PR ready to merge", "Changes requested"]) {
    const after = [approved, line("v", text), next];
    assert.equal(reuse(after), undefined, text);
    assert.equal(stillOpen(after, grant.round), false, text);
  }
  for (const text of [ask.replace("fix/a","fix/b"), ask.replace("o/r","o/b"), ask.replace("push","merge")])
    assert.equal(reuse([{ ...approved, text }, next]), undefined);
  assert.equal(reuse([{ ...approved, labels: { approval: "given" } }, next]), undefined);
  assert.equal(roundLabel({ ...grant, level: "production" }, "t", "codex", secret), undefined);
  assert.equal(roundLabel({ ...grant, project: "app" }, "t", "codex", secret), undefined);
});

test("a different requested target or level never attaches an existing grant", () => {
  for (const text of ["repo=o/other", "Repository: o/other", "branch=fix/b", "project=app", "level=production", "Merge PR #2", "Deploy to production"]) {
    assert.equal(reuse([approved, line("j", text)]), undefined, text);
  }
  assert.equal(reuse([approved, line("j", "repo=o/r branch=fix/a")])?.repoId, "42");
});

test("handbacks and conditional statements are not final verdicts", () => {
  for (const text of ["PR ready to merge after review", "PASS: 23 tests", "PASS if the owner agrees", "BLOCK\nPR ready to merge after fixes", "Fixed at abc1234\nPR ready to merge once reviewed", "PR #7 is ready to merge?"])
    assert.equal(news(intakeReport(job, null, text)), false, text);
});

test("only real news reaches the signed POST, with delivery identity and approval link intact", async () => {
  const { deliverReport } = await import("../lib/intake.ts");
  const { sign } = await import("../lib/wake.ts");
  const calls: RequestInit[] = [];
  const fetcher: typeof fetch = async (_, init) => { calls.push(init!); return new Response(); };
  const hook = { url: "https://example.invalid", secret };
  for (const answer of [block, "Fixed at abc1234", "Committed locally", "Awaiting review"]) {
    await deliverReport(hook, intakeReport(job, null, answer), "caller", [], fetcher);
  }
  assert.equal(calls.length, 0);
  for (const answer of [ask, "PASS", null]) {
    const report = intakeReport(job, null, answer, new Date(), "answer", () => "link");
    await deliverReport(hook, report, "caller", [block], fetcher);
    const request = calls.at(-1)!;
    const headers = new Headers(request.headers);
    assert.equal(request.method, "POST");
    assert.equal(headers.get("x-board-delivery"), "j:codex:finished");
    assert.equal(headers.get("x-board-signature"), sign(secret, headers.get("x-board-timestamp")!, String(request.body)));
    if (answer === ask) assert.equal(JSON.parse(String(request.body)).approval.link, "link");
  }
  assert.equal(calls.length, 3);
});

test("repeated delivery of one reviewed head does not count as multiple fix rounds", () => {
  const different = (sha: string) => block.replace("abc1234", sha);
  assert.ok(!news(intakeReport(job, null, block), [block, block, block]));
  assert.ok(news(intakeReport(job, null, block), [different("eee1234"), different("aaa1234"), different("bbb1234")]));
  assert.ok(!news(intakeReport(job, null, block), [different("eee1234"), different("aaa1234"), different("bbb1234").replace("#2", "#3")]));
});

test("a verdict on its own line ends a round even below a review summary", () => {
  for (const text of ["Review complete\nVerdict: BLOCK", "Review complete\n**BLOCK** — fix it", "❌ BLOCK", "✅ PASS", "Review complete\nFinal verdict: PASS"]) {
    assert.equal(reuse([approved, line("v", text), next]), undefined, text);
  }
});

test("the receipt is bound to the request id and permanent repository id", () => {
  assert.equal(reuse([{ ...approved, id: "copy" }, next]), undefined);
  assert.equal(reuse([{ ...approved, labels: { approval: "given", round: approved.labels!.round.replace(/^42/, "99") } }, next]), undefined);
  assert.equal(reuse([{ ...approved, labels: { ...approved.labels, approval: "rejected" } }, next]), undefined);
  assert.equal(reuseRound([approved, next], { id: "j", agent: "codex", thread: "t" }, "rotated"), undefined);
});
