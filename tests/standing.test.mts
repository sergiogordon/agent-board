import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { accessRules } from "../lib/access.ts";
import { approvalRequest } from "../lib/approval.ts";
import { scopeHash } from "../lib/approval-link.ts";
import { broker as run, type Github, readTicket, signTicket, type Ticket } from "../lib/broker.ts";
import { type Asked, decide, type Store } from "../lib/decision.ts";
import { autoApprove, branchOpen, cover, type Read, STANDING_LABEL, standingFor, standingLabel } from "../lib/standing.ts";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const DAY = 86_400_000;
const own = { repo: "sergiogordon/agent-board", project: "prj_board", repoId: "100" };
const who = { by: "Serg", via: "approval link, with passkey" };
const lookup = { repo: async (name: string) => ({ id: "7", name, main: "main" }), project: async () => null };
const asked = (line: string): Asked => ({ id: "msg_1", text: `Done.\n\n${line}`, createdAt: "2026-11-30T10:00:00Z" });
const push = asked("APPROVAL NEEDED: repo=acme/app branch=claude/fix — push the fix to claude/fix");

/** The thread line the site writes when the owner approves `push`. */
async function approvalNote(over: Partial<{ agent: string; branch: string; repoId: string; until: number; actor: string }> = {}) {
  const standing = (await standingFor({ level: "changes", plan: "p", repo: "acme/app", repoId: "7" }, approvalRequest(push.text)!, "Claude", lookup, NOW))!;
  const merged = { ...standing, ...Object.fromEntries(Object.entries(over).filter(([key]) => key !== "actor")) };
  return { by: { actor: over.actor ?? "site" }, labels: { [STANDING_LABEL]: standingLabel(merged) } };
}

const trusted = (actor: string) => actor === "site";
/** GitHub with an open pull request for the branch, unless told otherwise. */
const github = (over: Partial<Record<"ref" | "pulls" | "compare", { status: number; json?: unknown }>> = {}): Read => async (path) => {
  if (path.includes("/git/ref/")) return { status: 200, json: {}, ...over.ref };
  if (path.includes("/pulls?")) return { status: 200, json: [{ state: "open", merged_at: null }], ...over.pulls };
  return { status: 200, json: { ahead_by: 2 }, ...over.compare };
};
const covered = async (request: string, thread: Awaited<ReturnType<typeof approvalNote>>[], read: Read = github(), agent = "Claude", now = NOW + DAY) =>
  cover({ request: approvalRequest(request)!, agent, thread, trusted, lookup, read, now });

test("a follow-up push to the same branch is covered without a new approval, held to that branch", async () => {
  const out = await covered("APPROVAL NEEDED: repo=acme/app branch=claude/fix — push round two", [await approvalNote()]);
  assert.ok("grant" in out);
  assert.deepEqual(out.grant, { level: "changes", plan: "push round two", repo: "acme/app", repoId: "7", branch: "claude/fix" });
});

test("a standing approval for one branch doesn't cover a different or a new branch", async () => {
  const thread = [await approvalNote()];
  for (const line of ["repo=acme/app branch=claude/other", "repo=acme/app branch=claude/fix2", "repo=acme/app"]) {
    assert.ok("reason" in (await covered(`APPROVAL NEEDED: ${line} — push`, thread)), line);
  }
});

test("the default branch is never covered, even if a note somehow names it", async () => {
  const note = await approvalNote({ branch: "main" });
  assert.ok("reason" in (await covered("APPROVAL NEEDED: repo=acme/app branch=main — push to main", [note])));
  assert.equal(await standingFor({ level: "changes", plan: "p", repo: "acme/app", repoId: "7" }, { plan: "p", repo: "acme/app", project: "", branch: "MAIN" }, "Claude", lookup, NOW), null);
});

test("a request that names a Vercel project, or production, is never covered", async () => {
  const thread = [await approvalNote()];
  assert.ok("reason" in (await covered("APPROVAL NEEDED: repo=acme/app project=web branch=claude/fix — deploy", thread)));
  const production = { level: "production" as const, plan: "p", repo: "acme/app", repoId: "7" };
  assert.equal(await standingFor(production, approvalRequest(push.text)!, "Claude", lookup, NOW), null);
});

test("another agent, or a renamed-and-reused repository, doesn't inherit the approval", async () => {
  const thread = [await approvalNote()];
  assert.ok("reason" in (await covered(push.text, thread, github(), "Codex")));
  const reused = { ...lookup, repo: async (name: string) => ({ id: "99", name, main: "main" }) };
  assert.ok("reason" in (await cover({ request: approvalRequest(push.text)!, agent: "Claude", thread, trusted, lookup: reused, read: github(), now: NOW + DAY })));
});

test("a standing label written by anyone but the owner or the site is ignored", async () => {
  const forged = await approvalNote({ actor: "vercel:project:p:production+claude" });
  assert.ok("reason" in (await covered(push.text, [forged])));
});

test("the approval ends after seven days", async () => {
  const thread = [await approvalNote()];
  assert.ok("grant" in (await covered(push.text, thread, github(), "Claude", NOW + 7 * DAY - 1000)));
  assert.ok("reason" in (await covered(push.text, thread, github(), "Claude", NOW + 7 * DAY + 1000)));
});

test("the approval ends when the branch is merged, closed, deleted, or GitHub can't say", async () => {
  const thread = [await approvalNote()];
  const ends = {
    merged: github({ pulls: { status: 200, json: [{ state: "closed", merged_at: "2026-11-30T00:00:00Z" }] } }),
    "closed without merging": github({ pulls: { status: 200, json: [{ state: "closed", merged_at: null }] } }),
    deleted: github({ ref: { status: 404 } }),
    "folded into main without a pull request": github({ pulls: { status: 200, json: [] }, compare: { status: 200, json: { ahead_by: 0 } } }),
    "GitHub error": github({ pulls: { status: 500, json: null } }),
  };
  for (const [name, read] of Object.entries(ends)) assert.ok("reason" in (await covered(push.text, thread, read)), name);
  assert.equal(await branchOpen("acme/app", "claude/fix", "main", github({ pulls: { status: 200, json: [] } })), true);
});

test("approving a branch push records the standing approval in the note; rejecting or a main push records none", async () => {
  const notes: { text: string; labels?: Record<string, string> }[] = [];
  const store: Store = { note: async (_id, text, labels) => (notes.push({ text, labels }), "n1"), label: async () => {}, start: async () => true, lookup };
  const out = await decide(push, "approve", { who, own, agent: "Claude", now: new Date(NOW) }, store);
  assert.equal(out.status, 200);
  assert.equal((out.body.standing as { branch: string }).branch, "claude/fix");
  assert.match(notes[0].text, /also covers later fast-forward pushes by Claude to branch `claude\/fix`/);
  assert.equal(JSON.parse(notes[0].labels![STANDING_LABEL]).until, NOW + 7 * DAY);
  notes.length = 0;
  await decide(asked("APPROVAL NEEDED: repo=acme/app branch=main — push to main"), "approve", { who, own, agent: "Claude", now: new Date(NOW) }, store);
  assert.equal(notes[0].labels, undefined);
  assert.doesNotMatch(notes[0].text, /also covers/);
});

test("a covered request starts exactly one branch-held job, and an uncovered one starts nothing", async () => {
  const calls = { notes: [] as string[], starts: [] as unknown[], labels: [] as string[] };
  const store = { note: async (id: string) => (calls.notes.push(id), "n2"), label: async (state: "given") => void calls.labels.push(state), start: async (grant: unknown) => (calls.starts.push(grant), true) };
  const base = { thread: [await approvalNote()], trusted, lookup, read: github(), now: NOW + DAY };
  assert.equal(await autoApprove({ id: "msg_2", text: push.text }, "Claude", base, store), "started");
  assert.deepEqual(calls.starts, [{ level: "changes", plan: "push the fix to claude/fix", repo: "acme/app", repoId: "7", branch: "claude/fix" }]);
  assert.deepEqual([calls.notes, calls.labels], [["approval-msg_2"], ["given"]]);
  const other = await autoApprove({ id: "msg_3", text: "APPROVAL NEEDED: repo=acme/app branch=claude/new — push" }, "Claude", base, store);
  assert.ok(typeof other === "object" && "reason" in other);
  assert.equal(calls.starts.length, 1);
});

test("a branch named in the request changes its link fingerprint, and requests without one keep theirs", () => {
  const base = { plan: "p", repo: "a/b", project: "", level: "changes" as const };
  assert.notEqual(scopeHash(base), scopeHash({ ...base, branch: "x" }));
  assert.notEqual(scopeHash({ ...base, branch: "x" }), scopeHash({ ...base, branch: "y" }));
  // Links made before branches existed hash the old four fields, so they still open.
  assert.equal(scopeHash(base), createHash("sha256").update(JSON.stringify(["p", "a/b", "", "changes"])).digest("base64url").slice(0, 22));
  assert.deepEqual(approvalRequest("APPROVAL NEEDED: repo=a/b branch=`x/y` — do it"), { plan: "do it", repo: "a/b", project: "", branch: "x/y" });
});

const secret = "s3cret";
const ticket: Ticket = { repo: "o/r", repoId: "42", agent: "claude", thread: "t1", job: "j1", status: "m_77", run: "wrun_1", exp: Math.floor(Date.now() / 1000) + 3600, branch: "claude/fix" };
const sha = "a".repeat(40);
const fakeGithub = (): { github: Github; calls: unknown[][] } => {
  const calls: unknown[][] = [];
  return {
    calls,
    github: {
      rest: async (method, path, body) => (method === "GET" || calls.push([method, path, body]), { status: 200, json: path === "/repos/o/r" ? { id: 42, node_id: "R_1", default_branch: "main", full_name: "o/r" } : {} }),
      updateRefs: async () => (calls.push(["updateRefs"]), { ok: true }),
    },
  };
};

test("a branch ticket fast-forwards its own branch but can't create, replace or move another branch", async () => {
  const { github, calls } = fakeGithub();
  const go = (op: string, body: Record<string, unknown>) => run(op, ticket, body, github, async () => true);
  assert.equal((await go("update", { branch: "claude/fix", sha })).status, 200);
  assert.deepEqual(calls, [["PATCH", "/repos/o/r/git/refs/heads/claude/fix", { sha, force: false }]]);
  calls.length = 0;
  for (const [op, body] of [["update", { branch: "claude/other", sha }], ["update", { branch: "main", sha }], ["create", { ref: "refs/heads/claude/new", sha }], ["replace", { branch: "claude/fix", sha, expected: "b".repeat(40) }]] as const) {
    assert.equal((await go(op, { ...body })).status, 403, `${op} ${JSON.stringify(body)}`);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(readTicket(signTicket(ticket, secret), secret), ticket);
  assert.equal(readTicket(signTicket({ ...ticket, branch: "../main" }, secret), secret), null);
});

test("a job under a standing approval gets only the update route and no pull request, issue or merge writes", () => {
  const grant = { level: "changes" as const, plan: "p", repo: "o/r", repoId: "42", branch: "claude/fix", push: false, branches: { main: "main", broker: { host: "board.example", ticket: "t" } } };
  const rules = accessRules({ github: "gh" }, grant);
  const blocked = (host: string, method: string, path: string) => {
    const rule = rules[host].find(({ match }) => !match || ((!match.method || match.method.includes(method)) && new RegExp((match.path as { regex: string } | undefined)?.regex.replace("(?i)", "") ?? "").test(path)));
    return Boolean(rule?.response);
  };
  assert.equal(blocked("board.example", "POST", "/api/broker/update"), false);
  for (const op of ["create", "replace"]) assert.equal(blocked("board.example", "POST", `/api/broker/${op}`), true, op);
  for (const path of ["/repos/o/r/pulls", "/repos/o/r/issues", "/repos/o/r/issues/1/comments", "/repos/o/r/pulls/1/merge"]) assert.equal(blocked("api.github.com", "POST", path) || blocked("api.github.com", "PUT", path), true, path);
  assert.equal(blocked("api.github.com", "POST", "/repos/o/r/git/commits"), false);
});
