import assert from "node:assert/strict";
import { test } from "node:test";
import { broker as run, type Github, liveGithub, readTicket, signTicket, type Ticket } from "../lib/broker.ts";

const secret = "s3cret";
const ticket: Ticket = { repo: "o/r", repoId: "42", agent: "codex", thread: "t1", job: "j1", status: "m_77", run: "wrun_1", exp: Math.floor(Date.now() / 1000) + 3600 };
const zero = "0".repeat(40);
let running = true;
const broker = (op: string, t: Ticket, body: Record<string, unknown> | null, github: Github) => run(op, t, body, github, async () => running);
const sha = "a".repeat(40);
const old = "b".repeat(40);

function fake(over: Partial<Github> = {}) {
  const calls: unknown[][] = [];
  const github: Github = {
    rest: async (method, path, body) => (method === "GET" || calls.push([method, path, body]), { status: path === "/repos/o/r" ? 200 : 201, json: path === "/repos/o/r" ? { id: 42, node_id: "R_1", default_branch: "main", full_name: "o/r" } : {} }),
    updateRefs: async (id, updates) => (calls.push(["updateRefs", id, updates]), { ok: true }),
    ...over,
  };
  return { github, calls };
}

test("a ticket holds only for its signature and until it expires", () => {
  const text = signTicket(ticket, secret);
  assert.deepEqual(readTicket(text, secret), ticket);
  assert.equal(readTicket(text, "other"), null);
  assert.equal(readTicket(text.replace(/^./, "x"), secret), null);
  assert.equal(readTicket(`${text}.x`, secret), null);
  assert.equal(readTicket(text, ""), null);
  assert.equal(readTicket(signTicket({ ...ticket, exp: 1 }, secret), secret), null);
  assert.equal(readTicket("garbage", secret), null);
});

test("create makes branches, never tags, and never main", async () => {
  const { github, calls } = fake();
  assert.equal((await broker("create", ticket, { ref: "refs/heads/fix/a", sha }, github)).status, 200);
  assert.deepEqual(calls, [["POST", "/repos/o/r/git/refs", { ref: "refs/heads/fix/a", sha }]]);
  calls.length = 0;
  for (const ref of ["refs/tags/v1", "refs/tags/release", "tags/v1", "refs/heads/main", "refs/heads/MAIN", "refs/heads/x/../main", "refs/heads/a%2fb", "refs/heads/", "refs/heads/x.lock", "refs/notes/x", "refs/pull/1/head", "heads/x", "", 5]) {
    const answer = await broker("create", ticket, { ref, sha }, github);
    assert.ok(answer.status >= 400, String(ref));
  }
  assert.equal(calls.length, 0, "nothing reached GitHub");
});

test("the broker always acts on the ticket's repository, whatever the body says", async () => {
  const { github, calls } = fake();
  await broker("create", ticket, { ref: "refs/heads/fix", sha, repo: "evil/other" }, github);
  await broker("update", ticket, { branch: "fix", sha, repo: "evil/other" }, github);
  assert.ok(calls.every(([, path]) => String(path).startsWith("/repos/o/r/")));
});

test("update is never forced, and never moves main", async () => {
  const { github, calls } = fake();
  assert.equal((await broker("update", ticket, { branch: "fix/a", sha, force: true }, github)).status, 200);
  assert.deepEqual(calls[0], ["PATCH", "/repos/o/r/git/refs/heads/fix/a", { sha, force: false }]);
  assert.equal((await broker("update", ticket, { branch: "main", sha }, github)).status, 403);
  assert.equal((await broker("update", ticket, { branch: "Main", sha }, github)).status, 403);
  assert.equal((await broker("update", ticket, { branch: "../main", sha }, github)).status, 403);
  assert.equal(calls.length, 1);
});

test("replace is one conditional step: GitHub applies it only if the branch is still at the expected commit", async () => {
  const { github, calls } = fake();
  assert.equal((await broker("replace", ticket, { branch: "fix/a", sha, expected: old }, github)).status, 200);
  assert.deepEqual(calls.at(-1), ["updateRefs", "R_1", [{ name: "refs/heads/fix/a", before: old, after: sha, force: true }]]);
  assert.ok(!calls.some(([method]) => method === "PATCH"), "no unconditional ref write");
  // A lost race changes nothing and says so.
  const lost = fake({ updateRefs: async () => ({ ok: false, error: "ref changed" }) });
  const answer = await broker("replace", ticket, { branch: "fix/a", sha, expected: old }, lost.github);
  assert.equal(answer.status, 409);
  // Without the commit it expects, it won't run; and main is never replaced.
  assert.equal((await broker("replace", ticket, { branch: "fix/a", sha }, github)).status, 400);
  assert.equal((await broker("replace", ticket, { branch: "fix/a", sha, expected: "ae4" }, github)).status, 400);
  assert.equal((await broker("replace", ticket, { branch: "main", sha, expected: old }, github)).status, 403);
});

test("odd operations and bodies are refused", async () => {
  const { github, calls } = fake();
  assert.equal((await broker("delete", ticket, { branch: "fix", sha }, github)).status, 404);
  assert.equal((await broker("create", ticket, null, github)).status, 400);
  assert.equal((await broker("create", ticket, { ref: "refs/heads/fix", sha: "abc" }, github)).status, 400);
  assert.equal(calls.length, 0);
});

test("the all-zero commit id is neither a new value (a delete) nor an expected one (absent)", async () => {
  const { github, calls } = fake();
  for (const op of ["create", "update", "replace"]) {
    const body = { ref: "refs/heads/fix", branch: "fix", sha: zero, expected: old };
    assert.equal((await broker(op, ticket, body, github)).status, 400, `${op} sha`);
  }
  assert.equal((await broker("replace", ticket, { branch: "fix", sha, expected: zero }, github)).status, 400);
  assert.equal(calls.length, 0, "nothing reached GitHub");
});

test("the repository must still be the approved one, by id, and its current default branch is the protected one", async () => {
  const github = (info: Record<string, unknown>, status = 200): Github => ({
    rest: async (method) => (method === "GET" ? { status, json: info } : { status: 201, json: {} }),
    updateRefs: async () => ({ ok: true }),
  });
  const here = { id: 42, node_id: "R_1", default_branch: "main", full_name: "o/r" };
  // A name now pointing at another repository (rename, transfer, reuse) is refused for every operation.
  const other = github({ ...here, id: 43 });
  for (const op of ["create", "update", "replace"]) assert.equal((await broker(op, ticket, { ref: "refs/heads/fix", branch: "fix", sha, expected: old }, other)).status, 403, op);
  assert.equal((await broker("create", ticket, { ref: "refs/heads/fix", sha }, github(here, 404))).status, 502);
  // The default branch is read each time, not frozen at launch: if it moved to `develop`, develop is protected and main isn't.
  const moved = github({ ...here, default_branch: "develop" });
  assert.equal((await broker("update", ticket, { branch: "develop", sha }, moved)).status, 403);
  assert.equal((await broker("replace", ticket, { branch: "Develop", sha, expected: old }, moved)).status, 403);
  assert.equal((await broker("update", ticket, { branch: "main", sha }, moved)).status, 200);
  // Writes go to the repository's current name.
  const renamed = fake({ rest: async (method, path) => (method === "GET" ? { status: 200, json: { ...here, full_name: "o/new" } } : (calls.push([path]), { status: 201, json: {} })) });
  const calls: unknown[][] = [];
  await broker("create", ticket, { ref: "refs/heads/fix", sha }, renamed.github);
  assert.deepEqual(calls, [["/repos/o/new/git/refs"]]);
});

test("a ticket works only while its job is running", async () => {
  const { github, calls } = fake();
  running = false;
  try {
    for (const op of ["create", "update", "replace"]) assert.equal((await broker(op, ticket, { ref: "refs/heads/fix", branch: "fix", sha, expected: old }, github)).status, 403, op);
    assert.equal(calls.length, 0);
  } finally {
    running = true;
  }
  assert.equal((await broker("update", ticket, { branch: "fix", sha }, github)).status, 200);
});

test("a ticket needs a job and a numeric repository id", () => {
  for (const bad of [{ ...ticket, status: "" }, { ...ticket, run: undefined }, { ...ticket, repoId: "" }, { ...ticket, repoId: "abc" }, { ...ticket, job: "" }, { ...ticket, thread: undefined }, { ...ticket, agent: 5 }]) {
    assert.equal(readTicket(signTicket(bad as unknown as Ticket, secret), secret), null);
  }
});

test("the real adapter counts only a confirmed updateRefs as success", async () => {
  const answer = (status: number, body: string) => async () => new Response(body, { status });
  const swap = (fetcher: typeof fetch) => liveGithub("tok", fetcher).updateRefs("R_1", [{ name: "refs/heads/x", before: old, after: sha, force: true }]);
  assert.deepEqual(await swap(answer(200, JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }))), { ok: true });
  for (const [status, body] of [[200, "not json"], [200, "{}"], [200, JSON.stringify({ data: null })], [200, JSON.stringify({ data: { updateRefs: null } })], [200, JSON.stringify({ errors: [], data: {} })], [200, JSON.stringify({ errors: [{ message: "stale" }] })], [200, "null"], [502, JSON.stringify({ data: { updateRefs: {} } })]] as [number, string][]) {
    assert.equal((await swap(answer(status, body))).ok, false, body);
  }
  assert.equal((await swap(answer(200, JSON.stringify({ errors: [{ message: "stale" }] })))).error, "stale");
  // And through the broker, a malformed 200 is a refusal.
  const bad = fake({ updateRefs: (id, updates) => liveGithub("tok", answer(200, "<html>")).updateRefs(id, updates) });
  assert.equal((await broker("replace", ticket, { branch: "fix", sha, expected: old }, bad.github)).status, 409);
});

test("the real adapter rejects a payload that is an array, an empty shape, or beside malformed errors", async () => {
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 });
  const swap = (body: unknown) => liveGithub("tok", answer(body)).updateRefs("R_1", [{ name: "refs/heads/x", before: old, after: sha, force: true }]);
  for (const body of [
    { data: { updateRefs: [] } },
    { data: { updateRefs: {} } },
    { data: { updateRefs: { clientMutationId: 5 } } },
    { data: { updateRefs: [] }, errors: { message: "stale" } },
    { data: { updateRefs: { clientMutationId: null } }, errors: { message: "stale" } },
    { data: { updateRefs: { clientMutationId: null } }, errors: "x" },
    { data: { updateRefs: { clientMutationId: null } }, errors: null },
    [],
  ]) assert.equal((await swap(body)).ok, false, JSON.stringify(body));
  assert.equal((await swap({ data: { updateRefs: { clientMutationId: "m" } }, errors: [] })).ok, true);
  assert.equal((await swap({ data: { updateRefs: { clientMutationId: null } }, errors: null })).ok, false, "a present errors field must be an empty array");
});

test("a stop or a default-branch change that lands after the first checks is caught before the write", async () => {
  // The job stops while the request is being handled: active answers yes once, then no.
  let asked = 0;
  const { github, calls } = fake();
  const once = (op: string) => run(op, ticket, { ref: "refs/heads/fix", branch: "fix", sha, expected: old }, github, async () => ++asked === 1);
  for (const op of ["create", "update", "replace"]) {
    asked = 0;
    assert.equal((await once(op)).status, 403, op);
  }
  assert.equal(calls.length, 0, "nothing was written");
  // The default branch moves between the lookup and the write.
  let reads = 0;
  const shifting = fake({ rest: async (method, path) => (method === "GET" ? { status: 200, json: { id: 42, node_id: "R_1", default_branch: ++reads === 1 ? "main" : "fix", full_name: "o/r" } } : (calls.push([path]), { status: 201, json: {} })) });
  assert.equal((await broker("update", ticket, { branch: "fix", sha }, shifting.github)).status, 409);
  assert.equal(calls.length, 0);
  // A ticket whose time ran out while the request was in flight writes nothing either.
  const lapsed = { ...ticket, exp: Math.floor(Date.now() / 1000) - 1 };
  assert.equal((await broker("update", lapsed, { branch: "fix", sha }, github)).status, 403);
  assert.equal(calls.length, 0);
});

test("the clock is read again after the slow lookups, right before the write", async () => {
  const soon = { ...ticket, exp: Math.floor(Date.now() / 1000) + 1 };
  const { github, calls } = fake({ rest: async (method, path) => {
    if (method !== "GET") return calls.push([path]), { status: 201, json: {} };
    await new Promise((done) => setTimeout(done, 1200)); // a lookup slow enough to outlast the ticket
    return { status: 200, json: { id: 42, node_id: "R_1", default_branch: "main", full_name: "o/r" } };
  } });
  assert.equal((await broker("update", soon, { branch: "fix", sha }, github)).status, 403);
  assert.equal(calls.length, 0, "nothing was written");
});

test("a round only moves its feature branch and opens or updates its own PR", async () => {
  const scoped = { ...ticket, round: { branch: "fix/a", asked: "a" } };
  const { github, calls } = fake();
  for (const op of ["create", "update", "replace"]) {
    assert.equal((await broker(op, scoped, { ref: "refs/heads/fix/b", branch: "fix/b", sha, expected: old }, github)).status, 403);
  }
  assert.equal(calls.length, 0);
  for (let i = 0; i < 2; i++) assert.equal((await broker("update", scoped, { branch: "fix/a", sha }, github)).status, 200);
  assert.equal((await broker("pull", scoped, { title: "Fix", body: "Summary" }, github)).status, 200);
  assert.deepEqual(calls.at(-1), ["POST", "/repos/o/r/pulls", { title: "Fix", body: "Summary", head: "fix/a", base: "main" }]);
  for (const body of [{ head: "other" }, { base: "other" }, { merge: true }, { state: "closed" }])
    assert.ok((await broker("pull", scoped, { title: "Fix", ...body }, github)).status >= 400);
  const original = github.rest;
  for (const [ref, id, status] of [["fix/b", 42, 403], ["fix/a", 99, 403], ["fix/a", 42, 200]] as const) {
    github.rest = async (m,p,b) => m === "GET" && p.endsWith("/pulls/2") ? { status: 200, json: { head: { ref, repo: { id } } } } : original(m,p,b);
    assert.equal((await broker("pull", scoped, { number: 2, body: "Update" }, github)).status, status);
  }
});
