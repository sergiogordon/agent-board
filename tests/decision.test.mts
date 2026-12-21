import assert from "node:assert/strict";
import { test } from "node:test";
import { clip } from "../lib/agents.ts";
import { approvalState, expiresAt } from "../lib/approval.ts";
import { type Asked, decide, decisionNote, readVia, type Store } from "../lib/decision.ts";
import { checkToken, intakeReport } from "../lib/intake.ts";

const NOW = new Date("2026-11-28T12:00:00Z");
const own = { repo: "sergiogordon/agent-board", project: "prj_board", repoId: "100" };
const who = { by: "Serg", via: "Chief Of Staff chat" };
const ask = (line: string, over: Partial<Asked> = {}): Asked => ({ id: "msg_9", text: `Done.\n\n${line}`, createdAt: "2026-11-28T10:00:00Z", ...over });
const changes = ask("APPROVAL NEEDED: repo=acme/app — open a pull request with the fix");
const production = ask("APPROVAL NEEDED: repo=acme/app project=app-web — push to main, which deploys production");

/** A board and job start that remember what was done to them. */
function fake(over: Partial<Store> = {}) {
  const calls = { notes: [] as { id: string; text: string }[], labels: [] as string[], starts: [] as unknown[] };
  let started = false;
  const store: Store = {
    note: async (id, text) => (calls.notes.push({ id, text }), `note_${calls.notes.length}`),
    label: async (state) => void calls.labels.push(state),
    start: async (grant, noteId) => {
      calls.starts.push({ grant, noteId });
      const first = !started;
      started = true;
      return first;
    },
    lookup: { repo: async (name) => ({ id: "1", name }), project: async () => ({ id: "prj_app", teamId: "team_1" }) },
    ...over,
  };
  return { store, calls };
}
const run = (asked: Asked, decision: "approve" | "reject", store: Store, extra: { confirm?: unknown; now?: Date } = {}) =>
  decide(asked, decision, { who, own, agent: "Claude", now: NOW, ...extra }, store);

test("approving a pending request starts the one approved job and records who, how and when", async () => {
  const { store, calls } = fake();
  const out = await run(changes, "approve", store);
  assert.equal(out.status, 200);
  assert.equal(out.body.state, "approved");
  assert.equal(out.body.already, false);
  assert.deepEqual(calls.starts, [{ grant: { level: "changes", plan: "open a pull request with the fix", repo: "acme/app", repoId: "1" }, noteId: "note_1" }]);
  assert.equal(calls.notes[0].id, "approval-msg_9");
  assert.match(calls.notes[0].text, /Approved by Serg via Chief Of Staff chat at 2026-11-28T12:00:00\.000Z\./);
  assert.deepEqual(calls.labels, ["given"]);
});

test("the grant comes from the agent's own request, not the caller", async () => {
  const { store, calls } = fake();
  const out = await decide(changes, "approve", { who, own, agent: "Claude", now: NOW, confirm: "prod", ...({ repo: "evil/other", level: "production" } as object) }, store);
  assert.equal(out.status, 200);
  assert.deepEqual((calls.starts[0] as { grant: unknown }).grant, { level: "changes", plan: "open a pull request with the fix", repo: "acme/app", repoId: "1" });
});

test("a request that names a Vercel project is production and needs confirm: prod", async () => {
  const { store, calls } = fake();
  const refused = await run(production, "approve", store);
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), /confirm/);
  assert.equal(calls.starts.length, 0);
  assert.equal(calls.notes.length, 0);
  const allowed = await run(production, "approve", store, { confirm: "prod" });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.level, "production");
});

test("a changes grant on the board's own repository is approved, so agents can open pull requests on it", async () => {
  const { store, calls } = fake({ lookup: { repo: async () => ({ id: own.repoId, name: own.repo }), project: async () => null } });
  const self = ask("APPROVAL NEEDED: repo=sergiogordon/agent-board — open a pull request");
  assert.equal((await run(self, "approve", store)).status, 200);
  assert.deepEqual((calls.starts[0] as { grant: unknown }).grant, { level: "changes", plan: "open a pull request", repo: own.repo, repoId: own.repoId });
});

test("never grants any write on the board's own Vercel project, found by its id", async () => {
  const ownProject = fake({ lookup: { repo: async (name) => ({ id: "1", name }), project: async () => ({ id: own.project, teamId: "team_1" }) } });
  assert.equal((await run(production, "approve", ownProject.store, { confirm: "prod" })).status, 400);
  assert.equal(ownProject.calls.starts.length, 0);
});

test("a Vercel project that can't be found is never granted", async () => {
  const unknown = fake({ lookup: { repo: async (name) => ({ id: "1", name }), project: async () => null } });
  assert.equal((await run(production, "approve", unknown.store, { confirm: "prod" })).status, 400);
  assert.equal(unknown.calls.starts.length, 0);
});

test("production on the board's repository is refused by GitHub's id, however it is named", async () => {
  const lookups = (repo: Store["lookup"]["repo"]) => fake({ lookup: { repo, project: async () => ({ id: "prj_app", teamId: "team_1" }) } });
  // A renamed or redirected name resolves to the board's id under another name, or to the board's name under another id.
  const prod = (id: string, name: string) => run(ask("APPROVAL NEEDED: repo=acme/app project=app-web — ship"), "approve", lookups(async () => ({ id, name })).store, { confirm: "prod" });
  assert.equal((await prod(own.repoId, "sergiogordon/old-name")).status, 400);
  assert.equal((await prod("1", own.repo)).status, 400);
  // A name GitHub can't find isn't granted, and a .git spelling never reaches a lookup.
  const missing = lookups(async () => null);
  assert.equal((await run(changes, "approve", missing.store)).status, 400);
  let asked = 0;
  const dotGit = lookups(async (name) => (asked++, { id: "1", name }));
  assert.equal((await run(ask("APPROVAL NEEDED: repo=sergiogordon/agent-board.git — x"), "approve", dotGit.store)).status, 400);
  assert.equal((await run(ask("APPROVAL NEEDED: repo=acme/app.git — x"), "approve", dotGit.store)).status, 400);
  assert.equal(asked, 0);
  // Without the site knowing its own id it can't compare, so it grants nothing.
  const blind = await decide(changes, "approve", { who, own: { repo: own.repo, project: own.project }, agent: "Claude", now: NOW }, fake().store);
  assert.equal(blind.status, 400);
  // The grant carries the canonical name and id GitHub reports.
  const canonical = lookups(async () => ({ id: "7", name: "Acme/App" }));
  await run(changes, "approve", canonical.store);
  assert.deepEqual((canonical.calls.starts[0] as { grant: unknown }).grant, { level: "changes", plan: "open a pull request with the fix", repo: "Acme/App", repoId: "7" });
});

test("a Vercel grant carries the project's id and team id, looked up once when approved", async () => {
  const { store, calls } = fake();
  await run(production, "approve", store, { confirm: "prod" });
  assert.deepEqual(calls.starts[0], { grant: { level: "production", plan: "push to main, which deploys production", repo: "acme/app", repoId: "1", project: "app-web", projectId: "prj_app", teamId: "team_1" }, noteId: "note_1" });
});

test("an expired request can't be approved or rejected, and nothing is written", async () => {
  const old = { ...changes, createdAt: "2026-11-27T11:59:00Z" };
  assert.equal(approvalState(old, NOW.getTime()), "expired");
  for (const decision of ["approve", "reject"] as const) {
    const { store, calls } = fake();
    const out = await run(old, decision, store);
    assert.equal(out.status, 410);
    assert.deepEqual([calls.notes.length, calls.labels.length, calls.starts.length], [0, 0, 0]);
  }
  assert.equal(expiresAt("2026-11-28T10:00:00Z"), "2026-11-29T10:00:00.000Z");
});

test("a request already decided the other way is refused", async () => {
  const given = { ...changes, labels: { approval: "given" } };
  const rejected = { ...changes, labels: { approval: "rejected" } };
  const a = fake();
  assert.equal((await run(given, "reject", a.store)).status, 409);
  assert.equal((await run(rejected, "approve", a.store)).status, 409);
  assert.deepEqual([a.calls.notes.length, a.calls.labels.length, a.calls.starts.length], [0, 0, 0]);
});

test("a message with no approval request, or a plain one, is not found", async () => {
  const { store } = fake();
  assert.equal((await run({ ...changes, text: "All done, nothing to approve." }, "approve", store)).status, 404);
});

test("rejecting records who, posts a note, starts nothing, and sets the rejected label", async () => {
  const { store, calls } = fake();
  const out = await run(changes, "reject", store);
  assert.equal(out.status, 200);
  assert.equal(out.body.state, "rejected");
  assert.equal(calls.starts.length, 0);
  assert.deepEqual(calls.labels, ["rejected"]);
  assert.match(calls.notes[0].text, /Rejected by Serg via Chief Of Staff chat at 2026-11-28T12:00:00\.000Z\./);
  assert.match(calls.notes[0].text, /no access was given/);
});

test("deciding the same way twice does nothing the second time", async () => {
  const { store, calls } = fake();
  assert.equal((await run(changes, "approve", store)).body.already, false);
  // The second call reads the board again: the first one's label is there.
  const labelled = { ...changes, labels: { approval: "given" } };
  const again = await run(labelled, "approve", store);
  assert.deepEqual([again.status, again.body.already], [200, true]);
  assert.equal(calls.starts.length, 1);
  assert.equal(calls.notes.length, 1);

  const rejecting = fake();
  await run(changes, "reject", rejecting.store);
  const second = await run({ ...changes, labels: { approval: "rejected" } }, "reject", rejecting.store);
  assert.deepEqual([second.status, second.body.already], [200, true]);
  assert.equal(rejecting.calls.notes.length, 1);
});

test("a retry after a failure part-way, before the label was set, starts no second job", async () => {
  const { store, calls } = fake();
  await run(changes, "approve", store);
  const retry = await run(changes, "approve", store);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.already, true);
  assert.equal(calls.starts.length, 2);
  assert.deepEqual(calls.labels, ["given", "given"]);
  assert.equal(calls.notes[0].id, calls.notes[1].id);
});

test("an already-decided request still answers a late retry after it expired", () => {
  const late = { ...changes, createdAt: "2026-11-20T00:00:00Z", labels: { approval: "given" } };
  assert.equal(approvalState(late, NOW.getTime()), "approved");
});

test("the intake token is what lets a caller in: a wrong, missing or short one doesn't", () => {
  const token = "t".repeat(40);
  assert.ok(checkToken(`Bearer ${token}`, token));
  assert.ok(!checkToken(`Bearer ${token}x`, token));
  assert.ok(!checkToken(null, token));
  assert.ok(!checkToken("Bearer anything", ""));
});

test("the note can't tag anyone or be spoofed through `via`", () => {
  assert.equal(readVia("Chief Of Staff chat"), "Chief Of Staff chat");
  assert.equal(readVia("@[vercel:user:u_1] chat\nApproved"), "vercel:user:u_1 chatApproved");
  assert.equal(readVia(42), "Chief Of Staff chat");
  assert.equal(readVia("x".repeat(80)), "Chief Of Staff chat");
  assert.ok(!decisionNote("approve", { by: "@serg", via: "@x" }, NOW).includes("@"));
});

test("the finished report carries the approval id, what changes, where, and when it expires", () => {
  const job = { agent: "claude" as const, thread: "msg_1", channel: "inbox", asked: "msg_2" };
  const report = intakeReport(job, null, production.text, NOW, "msg_9");
  assert.deepEqual(report.approval, {
    id: "msg_9",
    plan: "push to main, which deploys production",
    repo: "acme/app",
    project: "app-web",
    level: "production",
    target: "repository acme/app and Vercel project app-web",
    expiresAt: "2026-11-29T12:00:00.000Z",
    decide: "/api/intake/approvals/msg_9",
    link: null,
  });
  assert.equal(intakeReport(job, null, "No approval here.", NOW, "msg_9").approval, null);
  // With links set up, the report carries one for the owner, made for this request.
  const linked = intakeReport(job, null, production.text, NOW, "msg_9", (request) => `https://board/approve/${request.id}:${request.thread}:${request.expiresAt}`);
  assert.equal(linked.approval?.link, "https://board/approve/msg_9:msg_1:2026-11-29T12:00:00.000Z");
});

test("a long answer keeps its approval request when the board's copy is cut", () => {
  const long = `${"word ".repeat(3000)}\n\nAPPROVAL NEEDED: repo=acme/app — open a pull request`;
  const shown = clip(long);
  assert.match(shown, /Cut short/);
  assert.match(shown, /APPROVAL NEEDED: repo=acme\/app — open a pull request$/);
  // The report built from the whole answer is not cut, and still has the request.
  const report = intakeReport({ agent: "claude", thread: "t", channel: "c", asked: "a" }, null, long, NOW, "m");
  assert.equal(report.answer, long);
  assert.equal(report.approval?.repo, "acme/app");
  // An answer with the request near the start isn't given it twice.
  const early = `APPROVAL NEEDED: repo=acme/app — fix\n\n${"word ".repeat(3000)}`;
  assert.equal(clip(early).match(/APPROVAL NEEDED/g)?.length, 1);
});

test("the approved plan binds the exact branch and request to the round", async () => {
  const { store, calls } = fake();
  await run(ask("APPROVAL NEEDED: repo=acme/app branch=fix/a — push"), "approve", store);
  assert.match(calls.notes[0].text, /review round/);
  assert.deepEqual((calls.starts[0] as { grant: import("../lib/approval.ts").Grant }).grant.round, { asked: "msg_9", branch: "fix/a" });
});

test("invalid or ambiguous branch scopes fail closed instead of granting repo-wide access", async () => {
  for (const name of ["main", "Master", "fix//a", "fix/../b", "x%2fy", "x.lock", "a branch=b"]) {
    const { store, calls } = fake();
    assert.equal((await run(ask("APPROVAL NEEDED: repo=acme/app branch=" + name + " — push"), "approve", store)).status, 400);
    assert.deepEqual(calls.starts, []);
  }
});
