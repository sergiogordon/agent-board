import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accessRules } from "../lib/access.ts";
import { PUSH_BRANCH_SCRIPT } from "../lib/push-branch.ts";

type Call = { method: string; path: string; body: Record<string, unknown> };

/** A clone of o/r with one commit on main, and the tool written next to it. */
function clone() {
  const dir = mkdtempSync(join(tmpdir(), "push-branch-"));
  const repo = join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo }).toString().trim();
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repo]);
  git("config", "user.name", "Agent");
  git("config", "user.email", "agent@example.com");
  git("remote", "add", "origin", "https://github.com/o/r.git");
  // Never reach the real GitHub: the tool's closing fetch finds an empty repository here instead.
  execFileSync("git", ["init", "--quiet", "--bare", join(dir, "origin.git")]);
  git("config", `url.${join(dir, "origin.git")}.insteadOf`, "https://github.com/o/r.git");
  writeFileSync(join(repo, "keep.txt"), "keep\n");
  writeFileSync(join(repo, "gone.txt"), "gone\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "start");
  const tool = join(dir, "push-branch.cjs");
  writeFileSync(tool, PUSH_BRANCH_SCRIPT);
  return { repo, git, tool };
}

/** A stand-in for GitHub's API that records each call, answers with made-up ids, and knows the given branches.
 * A branch given as a list answers each read with the next tip, keeping the last: a branch someone moves meanwhile. */
async function github(branches: Record<string, string | string[]>) {
  const calls: Call[] = [];
  let next = 0;
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const path = request.url!.replace(/^\/repos\/o\/r/, "");
      const call = { method: request.method!, path, body: text ? JSON.parse(text) : {} };
      calls.push(call);
      const send = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (call.method === "GET" && path === "") return send(200, { default_branch: "main" });
      const ref = /^\/git\/ref\/heads\/(.+)$/.exec(path);
      if (call.method === "GET" && ref) {
        const tips = branches[ref[1]];
        const tip = Array.isArray(tips) ? (tips.length > 1 ? tips.shift() : tips[0]) : tips;
        return tip ? send(200, { object: { sha: tip } }) : send(404, {});
      }
      if (call.method === "POST" && /^\/git\/(blobs|trees|commits)$/.test(path)) return send(201, { sha: `made${++next}`.padEnd(40, "0") });
      if (/^\/git\/refs/.test(path)) return send(200, {});
      send(500, { path });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { calls, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

function run(tool: string, repo: string, api: string, ...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [tool, ...args], { cwd: repo, env: { ...process.env, GH_TOKEN: "test-token", PUSH_BRANCH_API: api, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

/** Whether the sandbox's firewall, for a change approved on o/r with an unguarded main, lets this call through. */
function firewallAllows({ method, path }: Call): boolean {
  const rules = accessRules({ github: true }, { level: "changes", plan: "fix", repo: "o/r", push: false, branches: { main: "main" } })["api.github.com"];
  const rule = rules.find(({ match }) => {
    const pattern = (match?.path as { regex: string } | undefined)?.regex;
    if (match?.method && !match.method.includes(method)) return false;
    return !pattern || new RegExp(pattern.replace(/^\(\?i\)/, ""), "i").test(`/repos/o/r${path}`);
  });
  return Boolean(rule && !rule.response);
}

test("new commits go to a new branch through the API, each with its files, author and parent", async () => {
  const { repo, git, tool } = clone();
  const main = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "fix/audit");
  writeFileSync(join(repo, "audit.ts"), "export const audit = 1;\n");
  git("rm", "--quiet", "gone.txt");
  git("add", ".");
  git("commit", "--quiet", "-m", "Fix the audit log\n\nWith a body.");
  writeFileSync(join(repo, "keep.txt"), "kept\n");
  git("commit", "--quiet", "-am", "Second");
  const api = await github({ main });
  try {
    const { code, out } = await run(tool, repo, api.url, "fix/audit");
    assert.equal(code, 0, out);
    assert.match(out, /Sent 2 commits to fix\/audit/);
    const writes = api.calls.filter((call) => call.method !== "GET");
    assert.deepEqual(
      writes.map((call) => `${call.method} ${call.path}`),
      ["POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/refs"],
    );
    assert.ok(writes.every(firewallAllows), "every write is one the firewall allows");
    assert.equal(Buffer.from(String(writes[0].body.content), "base64").toString(), "export const audit = 1;\n");
    assert.deepEqual(writes[1].body, {
      base_tree: git("rev-parse", `${main}^{tree}`),
      tree: [
        { path: "audit.ts", mode: "100644", type: "blob", sha: "made1".padEnd(40, "0") },
        { path: "gone.txt", mode: "100644", type: "blob", sha: null },
      ],
    });
    const first = writes[2].body as { message: string; parents: string[]; tree: string; author: { name: string; email: string } };
    assert.equal(first.message, "Fix the audit log\n\nWith a body.\n");
    assert.deepEqual(first.parents, [main]);
    assert.deepEqual([first.author.name, first.author.email], ["Agent", "agent@example.com"]);
    // The second commit builds on the first one as GitHub knows it.
    assert.equal(writes[4].body.base_tree, "made2".padEnd(40, "0"));
    assert.deepEqual(writes[5].body.parents, ["made3".padEnd(40, "0")]);
    assert.deepEqual(writes[6].body, { ref: "refs/heads/fix/audit", sha: "made6".padEnd(40, "0") });
  } finally {
    api.close();
  }
});

test("an existing branch is moved forward, never forced", async () => {
  const { repo, git, tool } = clone();
  git("checkout", "--quiet", "-b", "claude/workflow");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Already on GitHub");
  const there = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "a.txt"), "b\n");
  git("commit", "--quiet", "-am", "Update");
  const api = await github({ main: git("rev-parse", "main"), "claude/workflow": there });
  try {
    const { code, out } = await run(tool, repo, api.url, "claude/workflow");
    assert.equal(code, 0, out);
    const last = api.calls.at(-1)!;
    assert.deepEqual([last.method, last.path, last.body], ["PATCH", "/git/refs/heads/claude/workflow", { sha: "made3".padEnd(40, "0"), force: false }]);
    assert.ok(api.calls.filter((call) => call.method !== "GET").every(firewallAllows));
  } finally {
    api.close();
  }
});

test("it refuses main, odd names, and a branch that moved on without you", async () => {
  const { repo, git, tool } = clone();
  const api = await github({ main: git("rev-parse", "HEAD"), elsewhere: "f".repeat(40) });
  try {
    assert.match((await run(tool, repo, api.url, "main")).out, /can't send to main/);
    assert.match((await run(tool, repo, api.url, "../main")).out, /plain branch name/);
    assert.match((await run(tool, repo, api.url, "x.lock")).out, /plain branch name/);
    const moved = await run(tool, repo, api.url, "elsewhere");
    assert.equal(moved.code, 1);
    assert.match(moved.out, /can't find fffffff/);
    assert.ok(api.calls.every((call) => call.method === "GET"), "nothing was written");
  } finally {
    api.close();
  }
});

/** A clone whose branch was rebased onto main after an older version of it reached GitHub. */
function rebased() {
  const made = clone();
  const { repo, git } = made;
  git("checkout", "--quiet", "-b", "claude/workflow");
  writeFileSync(join(repo, "a.txt"), "old\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Old version");
  const old = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "main");
  writeFileSync(join(repo, "keep.txt"), "main moved\n");
  git("commit", "--quiet", "-am", "Main moved on");
  const main = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-B", "claude/workflow");
  writeFileSync(join(repo, "a.txt"), "new\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Rebased version");
  return { ...made, old, main };
}

test("a rebased branch is replaced only while it's still at the tip you name", async () => {
  const { repo, tool, old, main } = rebased();
  const api = await github({ main, "claude/workflow": old });
  try {
    const plain = await run(tool, repo, api.url, "claude/workflow");
    assert.equal(plain.code, 1);
    assert.match(plain.out, new RegExp(`--replace ${old.slice(0, 7)}`), "it says how to replace");
    assert.ok(api.calls.every((call) => call.method === "GET"), "nothing was written without --replace");

    const { code, out } = await run(tool, repo, api.url, "claude/workflow", "--replace", old.slice(0, 7));
    assert.equal(code, 0, out);
    assert.match(out, new RegExp(`Replaced claude/workflow \\(was ${old.slice(0, 7)}\\) with 1 commit`));
    const writes = api.calls.filter((call) => call.method !== "GET");
    assert.deepEqual(
      writes.map((call) => `${call.method} ${call.path}`),
      ["POST /git/blobs", "POST /git/trees", "POST /git/commits", "PATCH /git/refs/heads/claude/workflow"],
    );
    // Sent on top of main, not the old version, and checked once more right before the swap.
    assert.deepEqual(writes[2].body.parents, [main]);
    assert.deepEqual(writes[3].body, { sha: "made3".padEnd(40, "0"), force: true });
    const before = api.calls.indexOf(writes[3]) - 1;
    assert.equal(`${api.calls[before].method} ${api.calls[before].path}`, "GET /git/ref/heads/claude/workflow");
    assert.ok(writes.every(firewallAllows), "every write is one the firewall allows");
  } finally {
    api.close();
  }
});

test("replacing stops if the branch isn't where you saw it, before or during the send", async () => {
  const { repo, tool, old, main } = rebased();
  const other = "e".repeat(40);
  const stale = await github({ main, "claude/workflow": other });
  try {
    const result = await run(tool, repo, stale.url, "claude/workflow", "--replace", old);
    assert.equal(result.code, 1);
    assert.match(result.out, /is at eeeeeee, not/);
    assert.ok(stale.calls.every((call) => call.method === "GET"), "nothing was written");
  } finally {
    stale.close();
  }
  // Someone moves it while the commits are being sent: the new commits exist, but the branch isn't touched.
  const racing = await github({ main, "claude/workflow": [old, other] });
  try {
    const result = await run(tool, repo, racing.url, "claude/workflow", "--replace", old);
    assert.equal(result.code, 1);
    assert.match(result.out, /changed while sending; nothing was replaced/);
    assert.ok(!racing.calls.some((call) => call.method === "PATCH"), "the branch wasn't moved");
  } finally {
    racing.close();
  }
});

test("--replace refuses main, a missing branch, an odd sha, and leaving the branch empty", async () => {
  const { repo, git, tool, old, main } = rebased();
  const api = await github({ main, "claude/workflow": old, empty: old });
  try {
    assert.match((await run(tool, repo, api.url, "main", "--replace", main)).out, /can't send to main/);
    assert.match((await run(tool, repo, api.url, "nowhere", "--replace", old)).out, /doesn't exist, so there's nothing to replace/);
    assert.match((await run(tool, repo, api.url, "claude/workflow", "--replace", "ae4")).out, /--replace needs the commit/);
    assert.match((await run(tool, repo, api.url, "claude/workflow", "--force")).out, /usage: push-branch/);
    assert.match((await run(tool, repo, api.url, "claude/workflow", "--replace")).out, /usage: push-branch/);
    git("checkout", "--quiet", "main");
    assert.match((await run(tool, repo, api.url, "empty", "--replace", old)).out, /no commits beyond main/);
    assert.ok(api.calls.every((call) => call.method === "GET"), "nothing was written");
  } finally {
    api.close();
  }
});
