import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { accessRules } from "../lib/access.ts";
import { approvalRequest, type Grant } from "../lib/approval.ts";
import { scopeHash } from "../lib/approval-link.ts";
import { broker as run, type Github, readTicket, signTicket, type Ticket } from "../lib/broker.ts";
import { type Asked, decide, type Store } from "../lib/decision.ts";
import { autoApprove, branchOpen, cover, type Read, scopeGrant, STANDING_LABEL, standingFor, standingLabel } from "../lib/standing.ts";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const DAY = 86_400_000;
const TIP = "c".repeat(40);
const own = { repo: "sergiogordon/agent-board", project: "prj_board", repoId: "100" };
const who = { by: "Serg", via: "approval link, with passkey" };
const lookup = { repo: async (name: string) => ({ id: "7", name, main: "main" }), project: async () => null };
const asked = (line: string): Asked => ({ id: "msg_1", text: `Done.\n\n${line}`, createdAt: "2026-11-30T10:00:00Z" });
const push = asked("APPROVAL NEEDED: repo=acme/app branch=claude/fix op=fast-forward — push the fix to claude/fix");
const grant = { level: "changes" as const, plan: "p", repo: "acme/app", repoId: "7" };

type Answers = Partial<Record<"ref" | "lineage" | "pulls" | "events" | "compare", { status: number; json?: unknown }>>;
/** GitHub with an open pull request for the branch and an unchanged tip, unless told otherwise. */
const github = (over: Answers = {}): Read => async (path) => {
  if (path.includes("/git/ref/")) return { status: 200, json: { object: { sha: TIP } }, ...over.ref };
  if (path.includes("/pulls?")) return { status: 200, json: [{ number: 5, state: "open", merged_at: null }], ...over.pulls };
  if (path.includes("/events")) return { status: 200, json: [], ...over.events };
  if (path.includes(`/compare/${TIP}...`)) return { status: 200, json: { status: "identical" }, ...over.lineage };
  return { status: 200, json: { ahead_by: 2 }, ...over.compare };
};

/** The thread line the site writes when the owner approves `push` with a passkey. */
async function approvalNote(over: Partial<{ agent: string; branch: string; repoId: string; until: number; actor: string }> = {}) {
  const standing = (await standingFor(grant, approvalRequest(push.text)!, "Claude", lookup, github(), NOW, true))!;
  const merged = { ...standing, ...Object.fromEntries(Object.entries(over).filter(([key]) => key !== "actor")) };
  return { by: { actor: over.actor ?? "site" }, labels: { [STANDING_LABEL]: standingLabel(merged) } };
}

const trusted = (actor: string) => actor === "site";
const covered = async (request: string, thread: Awaited<ReturnType<typeof approvalNote>>[], read: Read = github(), agent = "Claude", now = NOW + DAY) =>
  cover({ request: approvalRequest(request)!, agent, thread, trusted, lookup, read, now });
const FF = "APPROVAL NEEDED: repo=acme/app branch=claude/fix op=fast-forward";

test("a follow-up fast-forward to the same branch is covered without a new approval, held to that branch and the deadline", async () => {
  const out = await covered(`${FF} — push round two`, [await approvalNote()]);
  assert.ok("grant" in out);
  assert.deepEqual(out.grant, { level: "changes", plan: "push round two", repo: "acme/app", repoId: "7", branch: "claude/fix", op: "fast-forward", standing: { until: NOW + 7 * DAY, since: NOW, tip: TIP } });
});

test("a force-push or new-branch request naming the standing branch is not covered, only an explicit fast-forward is", async () => {
  const thread = [await approvalNote()];
  for (const line of ["op=replace", "op=create", ""]) assert.ok("reason" in (await covered(`APPROVAL NEEDED: repo=acme/app branch=claude/fix ${line} — push`, thread)), line || "no op");
});

test("a standing approval for one branch doesn't cover a different or a new branch", async () => {
  const thread = [await approvalNote()];
  for (const line of ["repo=acme/app branch=claude/other", "repo=acme/app branch=claude/fix2", "repo=acme/app"]) {
    assert.ok("reason" in (await covered(`APPROVAL NEEDED: ${line} op=fast-forward — push`, thread)), line);
  }
});

test("the default branch is never covered, even if a note somehow names it", async () => {
  const note = await approvalNote({ branch: "main" });
  assert.ok("reason" in (await covered("APPROVAL NEEDED: repo=acme/app branch=main op=fast-forward — push to main", [note])));
  const main = { plan: "p", repo: "acme/app", project: "", branch: "MAIN", op: "fast-forward" as const };
  assert.equal(await standingFor(grant, main, "Claude", lookup, github(), NOW, true), null);
  assert.equal((await scopeGrant(grant, main, lookup)).branch, undefined);
});

test("a request that names a Vercel project, or production, is never covered", async () => {
  const thread = [await approvalNote()];
  assert.ok("reason" in (await covered("APPROVAL NEEDED: repo=acme/app project=web branch=claude/fix op=fast-forward — deploy", thread)));
  assert.equal(await standingFor({ ...grant, level: "production" }, approvalRequest(push.text)!, "Claude", lookup, github(), NOW, true), null);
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
    merged: github({ pulls: { status: 200, json: [{ number: 5, state: "closed", merged_at: "2026-11-30T00:00:00Z" }] } }),
    "closed without merging": github({ pulls: { status: 200, json: [{ number: 5, state: "closed", merged_at: null }] } }),
    deleted: github({ ref: { status: 404 } }),
    "folded into main without a pull request": github({ pulls: { status: 200, json: [] }, compare: { status: 200, json: { ahead_by: 0 } } }),
    "GitHub error": github({ pulls: { status: 500, json: null } }),
  };
  for (const [name, read] of Object.entries(ends)) assert.ok("reason" in (await covered(push.text, thread, read)), name);
});

test("a pull request closed and then reopened after the approval doesn't bring the old approval back", async () => {
  const thread = [await approvalNote()];
  const reopened = github({ events: { status: 200, json: [{ event: "closed", created_at: new Date(NOW + 3600_000).toISOString() }, { event: "reopened", created_at: new Date(NOW + 7200_000).toISOString() }] } });
  assert.ok("reason" in (await covered(push.text, thread, reopened)));
  const before = github({ events: { status: 200, json: [{ event: "closed", created_at: new Date(NOW - 3600_000).toISOString() }, { event: "reopened", created_at: new Date(NOW - 1800_000).toISOString() }] } });
  assert.ok("grant" in (await covered(push.text, thread, before)));
});

test("a branch deleted and recreated, or rewritten, under the same name doesn't inherit the approval", async () => {
  const thread = [await approvalNote()];
  for (const status of ["diverged", "behind"]) assert.ok("reason" in (await covered(push.text, thread, github({ lineage: { status: 200, json: { status } } }))), status);
  assert.ok("reason" in (await covered(push.text, thread, github({ lineage: { status: 404 } }))));
  assert.equal(await branchOpen("acme/app", "claude/fix", "main", { since: NOW, tip: TIP }, github({ pulls: { status: 200, json: [] } })), true);
});

test("a new-branch, force-push or passkey-free approval records no standing approval, and the displayed branch scope still holds", async () => {
  const notes: { text: string; labels?: Record<string, string> }[] = [];
  const starts: Grant[] = [];
  const store: Store = { note: async (_id, text, labels) => (notes.push({ text, labels }), "n1"), label: async () => {}, start: async (g) => (starts.push(g), true), lookup, read: github() };
  const approve = (line: string, passkey: boolean) => decide(asked(line), "approve", { who, own, agent: "Claude", now: new Date(NOW), passkey }, store);
  const out = await approve(FF + " — push", true);
  assert.equal((out.body.standing as { branch: string }).branch, "claude/fix");
  assert.match(notes[0].text, /also covers later fast-forward pushes by Claude to branch `claude\/fix`/);
  assert.deepEqual(JSON.parse(notes[0].labels![STANDING_LABEL]), { agent: "Claude", repoId: "7", repo: "acme/app", branch: "claude/fix", until: NOW + 7 * DAY, since: NOW, tip: TIP });
  assert.deepEqual([starts[0].branch, starts[0].op], ["claude/fix", "fast-forward"]);
  for (const [line, passkey] of [[FF.replace("fast-forward", "create"), true], [FF.replace("fast-forward", "replace"), true], [FF, false], [FF, undefined], ["APPROVAL NEEDED: repo=acme/app branch=main op=fast-forward", true]] as const) {
    notes.length = 0;
    const result = await approve(line + " — push", passkey as boolean);
    assert.equal(result.body.standing, null, line);
    assert.equal(notes[0].labels, undefined, line);
    assert.doesNotMatch(notes[0].text, /also covers/);
  }
  // The first approval is held to what was displayed: `create` makes that branch only, and main gets no branch scope.
  assert.deepEqual(starts.slice(1, 3).map((g) => [g.branch, g.op]), [["claude/fix", "create"], ["claude/fix", "replace"]]);
  assert.equal(starts[3].branch, "claude/fix"); // without a passkey the one job is still held to the branch
  assert.equal(starts[5].branch, undefined);
});

test("a repository-only request, with no branch or op, still gets the repository-wide grant it always did", async () => {
  const starts: Grant[] = [];
  const store: Store = { note: async () => "n1", label: async () => {}, start: async (g) => (starts.push(g), true), lookup, read: github() };
  await decide(asked("APPROVAL NEEDED: repo=acme/app — open a pull request"), "approve", { who, own, agent: "Claude", now: new Date(NOW), passkey: true }, store);
  assert.deepEqual(starts[0], { level: "changes", plan: "open a pull request", repo: "acme/app", repoId: "7" });
});

test("a covered request starts exactly one branch-held job, and an uncovered one starts nothing", async () => {
  const calls = { notes: [] as string[], starts: [] as unknown[], labels: [] as string[] };
  const store = { note: async (id: string) => (calls.notes.push(id), "n2"), label: async (state: "given") => void calls.labels.push(state), start: async (g: unknown) => (calls.starts.push(g), true) };
  const base = { thread: [await approvalNote()], trusted, lookup, read: github(), now: NOW + DAY };
  assert.equal(await autoApprove({ id: "msg_2", text: push.text }, "Claude", base, store), "started");
  assert.deepEqual(calls.starts, [{ level: "changes", plan: "push the fix to claude/fix", repo: "acme/app", repoId: "7", branch: "claude/fix", op: "fast-forward", standing: { until: NOW + 7 * DAY, since: NOW, tip: TIP } }]);
  assert.deepEqual([calls.notes, calls.labels], [["approval-msg_2"], ["given"]]);
  const other = await autoApprove({ id: "msg_3", text: "APPROVAL NEEDED: repo=acme/app branch=claude/new op=fast-forward — push" }, "Claude", base, store);
  assert.ok(typeof other === "object" && "reason" in other);
  assert.equal(calls.starts.length, 1);
});

test("a branch named in the request changes its link fingerprint, and requests without one keep theirs", () => {
  const base = { plan: "p", repo: "a/b", project: "", level: "changes" as const };
  assert.notEqual(scopeHash(base), scopeHash({ ...base, branch: "x" }));
  assert.notEqual(scopeHash({ ...base, branch: "x" }), scopeHash({ ...base, branch: "y" }));
  // Links made before branches existed hash the old four fields, so they still open.
  assert.equal(scopeHash(base), createHash("sha256").update(JSON.stringify(["p", "a/b", "", "changes"])).digest("base64url").slice(0, 22));
  assert.deepEqual(approvalRequest("APPROVAL NEEDED: repo=a/b branch=`x/y` op=fast-forward — do it"), { plan: "do it", repo: "a/b", project: "", branch: "x/y", op: "fast-forward" });
  assert.notEqual(scopeHash({ ...base, branch: "x", op: "create" }), scopeHash({ ...base, branch: "x", op: "replace" }));
  assert.equal(approvalRequest("APPROVAL NEEDED: repo=a/b op=replace — do it")?.op, undefined);
});

const secret = "s3cret";
const ticket: Ticket = { repo: "o/r", repoId: "42", agent: "claude", thread: "t1", job: "j1", status: "m_77", run: "wrun_1", exp: Math.floor(Date.now() / 1000) + 3600, branch: "claude/fix", op: "fast-forward" };
const sha = "a".repeat(40);
const fakeGithub = (answers: Answers = {}): { github: Github; calls: unknown[][] } => {
  const calls: unknown[][] = [];
  const read = github(answers);
  return {
    calls,
    github: {
      rest: async (method, path, body) => {
        if (method !== "GET") return calls.push([method, path, body]), { status: 200, json: {} };
        if (path === "/repos/o/r") return { status: 200, json: { id: 42, node_id: "R_1", default_branch: "main", full_name: "o/r" } };
        return (await read(path)) ?? { status: 500, json: null };
      },
      updateRefs: async () => (calls.push(["updateRefs"]), { ok: true }),
    },
  };
};
const standingTicket: Ticket = { ...ticket, since: NOW, tip: TIP };

test("a branch ticket does only its own operation on its own branch: fast-forward, create, or replace", async () => {
  const other = "b".repeat(40);
  const cases: { op: Ticket["op"]; allowed: [string, Record<string, unknown>][]; refused: [string, Record<string, unknown>][] }[] = [
    { op: "fast-forward", allowed: [["update", { branch: "claude/fix", sha }]], refused: [["update", { branch: "claude/other", sha }], ["update", { branch: "main", sha }], ["create", { ref: "refs/heads/claude/fix", sha }], ["replace", { branch: "claude/fix", sha, expected: other }]] },
    { op: "create", allowed: [["create", { ref: "refs/heads/claude/fix", sha }], ["update", { branch: "claude/fix", sha }]], refused: [["create", { ref: "refs/heads/claude/other", sha }], ["update", { branch: "claude/other", sha }], ["replace", { branch: "claude/fix", sha, expected: other }]] },
    { op: "replace", allowed: [["replace", { branch: "claude/fix", sha, expected: other }]], refused: [["update", { branch: "claude/fix", sha }], ["create", { ref: "refs/heads/claude/fix", sha }], ["replace", { branch: "claude/other", sha, expected: other }]] },
  ];
  for (const each of cases) {
    const { github, calls } = fakeGithub();
    const go = (op: string, body: Record<string, unknown>) => run(op, { ...ticket, op: each.op }, body, github, async () => true);
    for (const [op, body] of each.allowed) assert.equal((await go(op, body)).status, 200, `${each.op} may ${op}`);
    const before = calls.length;
    for (const [op, body] of each.refused) assert.equal((await go(op, body)).status, 403, `${each.op} may not ${op} ${JSON.stringify(body)}`);
    assert.equal(calls.length, before);
  }
  assert.deepEqual(readTicket(signTicket(standingTicket, secret), secret), standingTicket);
  assert.equal(readTicket(signTicket({ ...ticket, branch: "../main" }, secret), secret), null);
  assert.equal(readTicket(signTicket({ ...ticket, branch: undefined }, secret), secret), null);
  assert.equal(readTicket(signTicket({ ...ticket, tip: TIP }, secret), secret), null);
});

test("a standing job's write is refused when the pull request closes or merges, or the branch is recreated or rewritten, after the job was queued", async () => {
  const go = async (answers: Answers) => {
    const { github, calls } = fakeGithub(answers);
    const out = await run("update", standingTicket, { branch: "claude/fix", sha }, github, async () => true);
    return { status: out.status, wrote: calls.length > 0 };
  };
  assert.deepEqual(await go({}), { status: 200, wrote: true });
  const closed = { events: { status: 200, json: [{ event: "closed", created_at: new Date(NOW + 1000).toISOString() }] } };
  const ends: Record<string, Answers> = {
    "merged": { pulls: { status: 200, json: [{ number: 5, state: "closed", merged_at: "2026-11-30T13:00:00Z" }] } },
    "closed": { pulls: { status: 200, json: [{ number: 5, state: "closed", merged_at: null }] }, ...closed },
    "closed then reopened": closed,
    "deleted": { ref: { status: 404 } },
    "recreated": { lineage: { status: 200, json: { status: "diverged" } } },
    "GitHub can't say": { pulls: { status: 502, json: null } },
  };
  for (const [name, answers] of Object.entries(ends)) assert.deepEqual(await go(answers), { status: 403, wrote: false }, name);
});

test("a standing ticket ends at the approval's deadline, even with job time left", () => {
  const exp = Math.floor(NOW / 1000) - 1;
  assert.equal(readTicket(signTicket({ ...standingTicket, exp }, secret), secret, NOW), null);
  assert.ok(readTicket(signTicket({ ...standingTicket, exp: exp + 10 }, secret), secret, NOW));
});

test("a job held to one branch gets only its operation's broker route and no pull request, issue or merge writes", () => {
  const base = { level: "changes" as const, plan: "p", repo: "o/r", repoId: "42", branch: "claude/fix", push: false, branches: { main: "main", broker: { host: "board.example", ticket: "t" } } };
  const blockedIn = (rules: ReturnType<typeof accessRules>) => (host: string, method: string, path: string) => {
    const rule = rules[host].find(({ match }) => !match || ((!match.method || match.method.includes(method)) && new RegExp((match.path as { regex: string } | undefined)?.regex.replace("(?i)", "") ?? "").test(path)));
    return Boolean(rule?.response);
  };
  const routes = { "fast-forward": ["update"], create: ["create", "update"], replace: ["replace"] } as const;
  for (const [op, open] of Object.entries(routes)) {
    const blocked = blockedIn(accessRules({ github: "gh" }, { ...base, op: op as "create" }));
    for (const route of ["create", "update", "replace"]) assert.equal(blocked("board.example", "POST", `/api/broker/${route}`), !(open as readonly string[]).includes(route), `${op} ${route}`);
    for (const path of ["/repos/o/r/pulls", "/repos/o/r/issues", "/repos/o/r/issues/1/comments", "/repos/o/r/pulls/1/merge"]) assert.equal(blocked("api.github.com", "POST", path) || blocked("api.github.com", "PUT", path), true, path);
    assert.equal(blocked("api.github.com", "POST", "/repos/o/r/git/commits"), false);
  }
});
