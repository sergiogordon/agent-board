import assert from "node:assert/strict";
import { test } from "node:test";
import { challengeFor } from "../lib/approval-link.ts";
import { batchPurpose, type Candidate, contentHash, type Item, keepBound, liveOps, MAX_BATCH, planFacts, prepare, readItems, readWindow, runBatch } from "../lib/batch.ts";
import { approveBatch, type Deps } from "../lib/batch-handler.ts";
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

const approveWith = (log: string[]) => (each: Item, c: Candidate) => decide(c.asked, "approve", { who: { by: "S", via: "b" }, own, agent: c.agent, now }, board(log, each.id));

test("batch approvals page: a later request edited while the first one runs is refused, not approved from the old snapshot", async () => {
  const log: string[] = [];
  const first = candidate("a", PUSH);
  const second = candidate("b", PUSH);
  const checked = await prepare([item(first), item(second)], loader([first, second]), now);
  assert.ok("ready" in checked);
  const live = new Map<string, Candidate>([["a", first], ["b", second]]);
  const results = await runBatch(
    checked.ready,
    (each, c) => {
      // While "a" is being approved, the agent edits "b" on the board.
      if (each.id === "a") live.set("b", candidate("b", "repo=o/app — push branch claude/other"));
      return approveWith(log)(each, c);
    },
    async (each) => live.get(each.id) ?? null,
    () => now,
  );
  assert.deepEqual(results.map((each) => [each.id, each.ok, each.status]), [["a", true, 200], ["b", false, 409]]);
  assert.match(results[1].error ?? "", /changed/);
  assert.equal(log.some((line) => line.includes(" b")), false, "the edited request never reached decide");
});

test("batch approvals page: a later request rejected or deleted while the first one runs is not approved", async () => {
  const log: string[] = [];
  const all = [candidate("a", PUSH), candidate("b", PUSH), candidate("c", PUSH)];
  const checked = await prepare(all.map((each) => item(each)), loader(all), now);
  assert.ok("ready" in checked);
  const live = new Map(all.map((each) => [each.asked.id, each]));
  const results = await runBatch(
    checked.ready,
    (each, c) => {
      if (each.id === "a") {
        live.set("b", candidate("b", PUSH, { labels: { approval: "rejected" } }));
        live.set("c", { ...candidate("c", PUSH), deleted: true });
      }
      return approveWith(log)(each, c);
    },
    async (each) => live.get(each.id) ?? null,
    () => now,
  );
  assert.deepEqual(results.map((each) => [each.id, each.status]), [["a", 200], ["b", 409], ["c", 404]]);
  assert.deepEqual(log.filter((line) => line.startsWith("start")), ["start a changes"]);
});

test("batch approvals page: a deleted request is refused up front", async () => {
  const gone = { ...candidate("a", PUSH), deleted: true };
  const checked = await prepare([item(gone)], loader([gone]), now);
  assert.ok("refused" in checked);
  assert.equal(checked.refused[0].status, 404);
});

test("batch approvals page: an edited request under the same id loses its tick and its production acknowledgement", () => {
  const read = candidate("a", PROD);
  const ticked = new Map([["a", contentHash(read.agent, read.request)], ["gone", "h"]]);
  const edited = candidate("a", "repo=o/app project=app — merge and deploy something else");
  const same = keepBound(ticked, [{ id: "a", hash: contentHash(read.agent, read.request) }]);
  assert.deepEqual([...same.keys()], ["a"]);
  assert.equal(keepBound(ticked, [{ id: "a", hash: contentHash(edited.agent, edited.request) }]).size, 0);
});

type Msg = { id: string; createdAt: string; re?: string };
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();

test("batch approvals page: the list reaches every channel, thread and reply in the approval window, not one capped page", async () => {
  const thread = (id: string, hours: number, replies: Msg[] = []) => ({ message: { id, createdAt: hoursAgo(hours) } as Msg, replies: replies.length, last: replies.at(-1) ?? null });
  const asks: Msg[] = [{ id: "ask1", createdAt: hoursAgo(2), re: "t1" }, { id: "ask2", createdAt: hoursAgo(3), re: "t3" }];
  const pages: Record<string, ReturnType<typeof thread>[][]> = {
    one: [[thread("t1", 2, [asks[0]]), thread("t2", 5)], [thread("t3", 30, [asks[1]])]],
    two: [[thread("t4", 100)]],
  };
  const threadsRead: string[] = [];
  const got = await readWindow<Msg>(
    {
      channels: async (after) => (after ? { channels: [{ path: "two" }], next: null } : { channels: [{ path: "one" }], next: "p2" }),
      threads: async ({ channel, before }) => {
        const index = before ? Number(before) : 0;
        return { threads: pages[channel][index], older: pages[channel][index + 1] ? String(index + 1) : null };
      },
      thread: async (id) => (threadsRead.push(id), { message: { id, createdAt: hoursAgo(2) }, replies: id === "t1" ? [asks[0]] : [asks[1]] }),
    },
    24,
    now,
  );
  // t3's root is 30h old but its newest reply is 3h old, so it is in the window. t4 is out of it.
  assert.deepEqual(got.messages.filter((each) => each.re).map((each) => each.id).sort(), ["ask1", "ask2"]);
  assert.deepEqual(threadsRead.sort(), ["t1", "t3"]);
  assert.deepEqual(got.incomplete, []);
});

test("batch approvals page: a channel or thread that can't be read, or a cursor that never ends, is reported rather than silently dropped", async () => {
  const root = (id: string): Msg => ({ id, createdAt: hoursAgo(1) });
  const got = await readWindow<Msg>(
    {
      channels: async () => ({ channels: [{ path: "bad" }, { path: "loop" }, { path: "half" }], next: null }),
      threads: async ({ channel }) => {
        if (channel === "bad") throw new Error("down");
        if (channel === "loop") return { threads: [{ message: root("x"), last: null }], older: "same" };
        return { threads: [{ message: root("y"), replies: 1, last: root("z") }], older: null };
      },
      thread: async () => {
        throw new Error("down");
      },
    },
    24,
    now,
  );
  assert.equal(got.incomplete.length, 3);
  assert.ok(got.incomplete.some((each) => each.includes("#bad")));
  assert.ok(got.incomplete.some((each) => each.includes("#loop")));
  assert.ok(got.incomplete.some((each) => each.includes("#half")));
  const failed = await readWindow<Msg>({ channels: async () => Promise.reject(new Error("no")), threads: async () => ({ threads: [] }), thread: async () => Promise.reject(new Error("no")) }, 24, now);
  assert.equal(failed.incomplete.length, 1);
});

test("batch approvals page: a repo-only plan to merge or push to main is flagged, and says it only gets changes access", () => {
  const merge = liveOps({ plan: "merge PR #4 into main", repo: "o/app", project: "" });
  assert.match(merge ?? "", /only grants changes/);
  assert.match(liveOps({ plan: "push the fix to main", repo: "o/app", project: "" }) ?? "", /only grants changes/);
  assert.match(liveOps({ plan: "deploy to production", repo: "o/app", project: "" }) ?? "", /only grants changes/);
  assert.match(liveOps({ plan: "merge and deploy", repo: "o/app", project: "app" }) ?? "", /production access/);
  assert.equal(liveOps({ plan: "push branch claude/fix", repo: "o/app", project: "" }), null);
  assert.equal(liveOps({ plan: "open a pull request from claude/fix", repo: "o/app", project: "" }), null);
});

/** The endpoint with fakes: one passkey check counter, a recorded log, and requests held by id. */
function endpoint(all: Candidate[], over: Partial<Deps<null>> = {}) {
  const log: string[] = [];
  const state = { passkeyChecks: 0, purposes: [] as string[] };
  const deps: Deps<null> = {
    sameOrigin: true,
    setupProblem: () => null,
    checkPasskey: (purpose) => (state.passkeyChecks++, state.purposes.push(purpose), null),
    load: loader(all) as Deps<null>["load"],
    approve: (each, c) => decide(c.asked, "approve", { confirm: each.prod ? "prod" : undefined, who: { by: "S", via: "batch" }, own, agent: c.agent, now }, board(log, each.id)),
    now: () => now,
    ...over,
  };
  return { deps, log, state };
}

test("batch endpoint: one passkey ceremony over the exact list approves every selected id", async () => {
  const all = [candidate("a", PUSH), candidate("b", PUSH), candidate("c", PUSH)];
  const { deps, log, state } = endpoint(all);
  const items = [item(all[0]), item(all[1])];
  const reply = await approveBatch(deps, { items });
  assert.equal(reply.status, 200);
  assert.equal(state.passkeyChecks, 1, "the assertion is verified once, not once per item");
  assert.deepEqual(state.purposes, [batchPurpose(items)]);
  assert.deepEqual((reply.body.results as { id: string; rowState: string }[]).map((each) => [each.id, each.rowState]), [["a", "approved"], ["b", "approved"]]);
  assert.equal(log.some((line) => line.startsWith("start c")), false, "the unselected request stays pending");
});

test("batch endpoint: a mix of valid and expired ids approves nothing and names the expired one", async () => {
  const all = [candidate("a", PUSH), candidate("b", PUSH, { createdAt: "2026-11-28T10:00:00Z" })];
  const { deps, log, state } = endpoint(all);
  const reply = await approveBatch(deps, { items: all.map((each) => item(each)) });
  assert.equal(reply.status, 409);
  assert.deepEqual(reply.body.refused, [{ id: "b", status: 410, error: "That request is more than a day old. Ask the agent again.", rowState: "expired" }]);
  assert.equal(state.passkeyChecks, 0, "no Face ID is asked over a list that would be refused");
  assert.deepEqual(log, [], "the valid one was not approved either");
});

test("batch endpoint: a request that expires after the check but before its turn comes back expired on its own row", async () => {
  const a = candidate("a", PUSH);
  const b = candidate("b", PUSH, { createdAt: "2026-11-28T12:30:00Z" });
  let clock = new Date("2026-11-29T12:00:00Z");
  const { deps } = endpoint([a, b], { now: () => clock, approve: async () => ((clock = new Date("2026-11-29T13:00:00Z")), { status: 200, body: { state: "approved" } }) });
  const reply = await approveBatch(deps, { items: [item(a), item(b)] });
  assert.equal(reply.status, 200);
  assert.deepEqual((reply.body.results as { id: string; rowState: string }[]).map((each) => [each.id, each.rowState]), [["a", "approved"], ["b", "expired"]]);
});

test("batch endpoint: a cross-site request, a missing or wrong passkey, or no passkey set up is refused and approves nothing", async () => {
  const all = [candidate("a", PUSH)];
  const items = [item(all[0])];
  for (const [over, status] of [
    [{ sameOrigin: false }, 403],
    [{ checkPasskey: () => "Approve with your passkey." }, 403],
    [{ checkPasskey: () => "Your passkey didn't check out. Try again." }, 403],
    [{ setupProblem: () => "Approvals need your passkey, but it isn't fully set up here." }, 503],
  ] as [Partial<Deps<null>>, number][]) {
    const { deps, log } = endpoint(all, over);
    const reply = await approveBatch(deps, { items });
    assert.equal(reply.status, status);
    assert.deepEqual(log, [], "nothing was approved");
  }
  const { deps } = endpoint(all);
  assert.equal((await approveBatch(deps, { items: [] })).status, 400);
  assert.equal((await approveBatch(deps, null)).status, 400);
});

test("batch endpoint: a passkey that signed a different list is refused", async () => {
  const all = [candidate("a", PUSH), candidate("b", PUSH)];
  const signed = batchPurpose([item(all[0])]);
  const { deps, log } = endpoint(all, { checkPasskey: (purpose) => (purpose === signed ? null : "Your passkey didn't check out. Try again.") });
  const reply = await approveBatch(deps, { items: [item(all[0]), item(all[1])] });
  assert.equal(reply.status, 403);
  assert.deepEqual(log, []);
});

test("batch approvals page: the PR number and link, branch, action and commit SHA are read from the plan", () => {
  const facts = planFacts({ plan: "push branch claude/batch-approvals (commit d75aa18, on main 4d37f98) and open PR #42", repo: "o/app", project: "" });
  assert.deepEqual(facts, { action: "open PR", pr: 42, prUrl: "https://github.com/o/app/pull/42", branch: "claude/batch-approvals", sha: "d75aa18" });
  assert.equal(planFacts({ plan: "merge https://github.com/o/app/pull/7 to main", repo: "o/app", project: "" }).action, "merge");
  assert.equal(planFacts({ plan: "merge https://github.com/o/app/pull/7 to main", repo: "", project: "" }).prUrl, "https://github.com/o/app/pull/7");
  const none = planFacts({ plan: "change a thing", repo: "o/app", project: "" });
  assert.deepEqual([none.pr, none.prUrl, none.sha, none.action], [null, null, null, "change"]);
});
