import assert from "node:assert/strict";
import { test } from "node:test";
import { challengeFor } from "../lib/approval-link.ts";
import { batchPurpose, type Candidate, contentHash, type Item, MAX_BATCH, prepare, readItems, runBatch } from "../lib/batch.ts";
import { decide, type Store } from "../lib/decision.ts";

const SECRET = "s".repeat(40);
const now = new Date("2026-11-29T12:00:00Z");
const own = { repo: "o/board", project: "board", repoId: "1" };

function asking(id: string, line: string, createdAt = "2026-11-29T10:00:00Z", labels?: Record<string, string>) {
  return { id, text: `Done.\nAPPROVAL NEEDED: ${line}`, createdAt, labels };
}
function candidate(id: string, line: string, extra: { createdAt?: string; labels?: Record<string, string>; approvable?: boolean; agent?: string } = {}): Candidate {
  const asked = asking(id, line, extra.createdAt, extra.labels);
  const request = { plan: line.replace(/^repo=\S+ (project=\S+ )?— /, ""), repo: /repo=(\S+)/.exec(line)?.[1] ?? "", project: /project=(\S+)/.exec(line)?.[1] ?? "" };
  return { asked, request, agent: extra.agent ?? "Claude", approvable: extra.approvable ?? true, context: null };
}
const item = (c: Candidate, prod = false): Item => ({ id: c.asked.id, thread: "root", hash: contentHash(c.agent, c.request), prod });
const loader = (all: Candidate[]) => async (each: Item) => all.find((c) => c.asked.id === each.id) ?? null;

const PUSH = "repo=o/app — push branch claude/fix";
const PROD = "repo=o/app project=app — merge and deploy";

test("batch approvals page: a batch signature can't be replayed with an extra or swapped approval", () => {
  const a = item(candidate("a", PUSH));
  const b = item(candidate("b", PUSH));
  const c = item(candidate("c", PUSH));
  const signed = challengeFor(SECRET, batchPurpose([a, b])).toString("base64url");
  assert.equal(challengeFor(SECRET, batchPurpose([b, a])).toString("base64url"), signed, "order doesn't matter");
  for (const other of [[a], [a, b, c], [a, c], [{ ...a, hash: "x" }, b], [{ ...a, thread: "other" }, b], [a, { ...b, prod: true }]]) {
    assert.notEqual(challengeFor(SECRET, batchPurpose(other)).toString("base64url"), signed);
  }
});

test("batch approvals page: nothing is auto-selected, an empty, oversized, duplicated or malformed tick list is refused", () => {
  assert.ok("problem" in readItems([]));
  assert.ok("problem" in readItems(undefined));
  const one = { id: "a", thread: "t", hash: "h" };
  assert.ok("problem" in readItems([one, one]));
  assert.ok("problem" in readItems(Array.from({ length: MAX_BATCH + 1 }, (_, i) => ({ ...one, id: `m${i}` }))));
  for (const bad of [{ ...one, id: "" }, { ...one, thread: 5 }, { ...one, hash: undefined }, { ...one, prod: "yes" }, null, "a"]) assert.ok("problem" in readItems([bad]));
  assert.deepEqual(readItems([one]), { items: [{ ...one, prod: false }] });
});

test("batch approvals page: an expired request refuses the whole batch and approves nothing", async () => {
  const fresh = candidate("a", PUSH);
  const old = candidate("b", PUSH, { createdAt: "2026-11-28T10:00:00Z" });
  const checked = await prepare([item(fresh), item(old)], loader([fresh, old]), now);
  assert.ok("refused" in checked);
  assert.deepEqual(checked.refused.map((each) => [each.id, each.status]), [["b", 410]]);
});

test("batch approvals page: an already decided request can't be ticked again", async () => {
  const given = candidate("a", PUSH, { labels: { approval: "given" } });
  const rejected = candidate("b", PUSH, { labels: { approval: "rejected" } });
  const checked = await prepare([item(given), item(rejected)], loader([given, rejected]), now);
  assert.ok("refused" in checked);
  assert.deepEqual(checked.refused.map((each) => each.status), [409, 409]);
});

test("batch approvals page: a request edited after the owner read it is refused, not approved as edited", async () => {
  const read = candidate("a", PUSH);
  const seen = item(read);
  const edited = candidate("a", "repo=o/app — push branch claude/other");
  const checked = await prepare([seen], loader([edited]), now);
  assert.ok("refused" in checked);
  assert.match(checked.refused[0].error, /changed/);
  // The same plan from another agent is a different request too.
  const swapped = candidate("a", PUSH, { agent: "Codex" });
  assert.ok("refused" in (await prepare([seen], loader([swapped]), now)));
});

test("batch approvals page: a production request needs its own acknowledgement, and a plain one never gets production", async () => {
  const prod = candidate("p", PROD);
  const refused = await prepare([item(prod, false)], loader([prod]), now);
  assert.ok("refused" in refused);
  assert.match(refused.refused[0].error, /Production/);
  assert.ok("ready" in (await prepare([item(prod, true)], loader([prod]), now)));
  // The acknowledgement is part of what the passkey signs.
  assert.notEqual(batchPurpose([item(prod, true)]), batchPurpose([item(prod, false)]));
});

test("batch approvals page: an agent that isn't switched on or isn't found refuses the batch", async () => {
  const off = candidate("a", PUSH, { approvable: false });
  const checked = await prepare([item(off), { id: "ghost", thread: "t", hash: "h", prod: false }], loader([off]), now);
  assert.ok("refused" in checked);
  assert.deepEqual(checked.refused.map((each) => each.status), [400, 404]);
});

/** A board that records what happened to each request. */
function board(log: string[], id: string): Store {
  return {
    note: async (noteId) => (log.push(`note ${id}`), noteId),
    label: async (state) => void log.push(`label ${id} ${state}`),
    start: async (grant) => (log.push(`start ${id} ${grant.level}`), true),
    lookup: { repo: async (name) => ({ id: "9", name }), project: async () => ({ id: "prj_app", teamId: "team" }) },
  };
}

test("batch approvals page: ticked requests are approved as if one by one, and unticked ones are never touched", async () => {
  const log: string[] = [];
  const all = [candidate("a", PUSH), candidate("b", PUSH), candidate("c", PROD)];
  const checked = await prepare([item(all[0]), item(all[2], true)], loader(all), now);
  assert.ok("ready" in checked);
  const results = await runBatch(checked.ready, (each, c) => decide(c.asked, "approve", { confirm: each.prod ? "prod" : undefined, who: { by: "Sergio", via: "batch" }, own, agent: c.agent, now }, board(log, each.id)));
  assert.deepEqual(results.map((each) => [each.id, each.ok, each.state]), [["a", true, "approved"], ["c", true, "approved"]]);
  assert.deepEqual(log.filter((line) => line.startsWith("start")), ["start a changes", "start c production"]);
  assert.equal(log.some((line) => line.includes(" b")), false, "the unticked request was left pending");
});

test("batch approvals page: one request failing doesn't stop or undo the others", async () => {
  const log: string[] = [];
  // A production grant on the board's own repo is refused by decide, as it is when approved alone.
  const own_ = candidate("x", "repo=o/board — merge to main and deploy production project=elsewhere");
  const fine = candidate("y", PUSH);
  const checked = await prepare([item(own_, true), item(fine)], loader([own_, fine]), now);
  assert.ok("ready" in checked);
  const results = await runBatch(checked.ready, (each, c) => (each.id === "y" && log.push("ran y"), decide(c.asked, "approve", { confirm: each.prod ? "prod" : undefined, who: { by: "S", via: "b" }, own, agent: c.agent, now }, board(log, each.id))));
  assert.deepEqual(results.map((each) => [each.id, each.ok]), [["x", false], ["y", true]]);
  assert.match(results[0].error ?? "", /own/);
  assert.ok(log.includes("start y changes"));
});

test("batch approvals page: an approval that throws is reported on its own and the rest still run", async () => {
  const a = candidate("a", PUSH);
  const b = candidate("b", PUSH);
  const results = await runBatch([{ item: item(a), candidate: a }, { item: item(b), candidate: b }], async (each) => {
    if (each.id === "a") throw new Error("board down");
    return { status: 200, body: { ok: true, state: "approved" } };
  });
  assert.deepEqual(results.map((each) => [each.id, each.ok]), [["a", false], ["b", true]]);
  assert.equal(results[0].error, "board down");
});

test("batch approvals page: approving twice is safe", async () => {
  const log: string[] = [];
  const a = candidate("a", PUSH, { labels: { approval: "given" } });
  const outcome = await decide(a.asked, "approve", { who: { by: "S", via: "b" }, own, agent: "Claude", now }, board(log, "a"));
  assert.equal(outcome.body.already, true);
  assert.deepEqual(log, []);
});
