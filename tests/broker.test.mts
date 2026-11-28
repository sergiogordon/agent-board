import assert from "node:assert/strict";
import { test } from "node:test";
import { broker, type Github, readTicket, signTicket } from "../lib/broker.ts";

const secret = "s3cret";
const ticket = { repo: "o/r", main: "main", exp: Math.floor(Date.now() / 1000) + 3600 };
const sha = "a".repeat(40);
const old = "b".repeat(40);

function fake(over: Partial<Github> = {}) {
  const calls: unknown[][] = [];
  const github: Github = {
    rest: async (method, path, body) => (calls.push([method, path, body]), { status: path === "/repos/o/r" ? 200 : 201, json: { node_id: "R_1" } }),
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
