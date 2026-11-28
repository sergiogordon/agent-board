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
async function github(branches: Record<string, string | string[]>, broker: Record<string, number> = {}) {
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
      const op = /^\/broker\/(create|update|replace)$/.exec(path);
      if (call.method === "POST" && op) return send(broker[op[1]] ?? 200, broker[op[1]] ? { error: "refused" } : { ok: true });
      send(500, { path });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { calls, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

function run(tool: string, repo: string, api: string, ...args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [tool, ...args], { cwd: repo, env: { ...process.env, PUSH_BRANCH_BROKER: `${api}/broker`, PUSH_BRANCH_API: api, GIT_TERMINAL_PROMPT: "0" } });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

const grant = { level: "changes" as const, plan: "fix", repo: "o/r", push: false, branches: { main: "main", broker: { host: "board.example", ticket: "tkt.sig" } } };

/** Whether the sandbox's firewall, for a change approved on o/r, lets this call through: GitHub's API, or the broker. */
function firewallAllows({ method, path }: Call): boolean {
  const rules = accessRules({ github: "gh-token" }, grant);
  const [host, url] = path.startsWith("/broker/") ? ["board.example", path.replace("/broker/", "/api/broker/tkt.sig/")] : ["api.github.com", `/repos/o/r${path}`];
  const rule = rules[host].find(({ match }) => {
    const pattern = (match?.path as { regex: string } | undefined)?.regex;
    if (match?.method && !match.method.includes(method)) return false;
    return !pattern || new RegExp(pattern.replace(/^\(\?i\)/, ""), "i").test(url);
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
      ["POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /broker/create"],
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
    assert.ok(api.calls.every((call) => !/\/git\/refs/.test(call.path) || call.method === "GET"), "the sandbox never writes a ref itself");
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
    assert.deepEqual([last.method, last.path, last.body], ["POST", "/broker/update", { branch: "claude/workflow", sha: "made3".padEnd(40, "0") }]);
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
      ["POST /git/blobs", "POST /git/trees", "POST /git/commits", "POST /broker/replace"],
    );
    // Sent on top of main, not the old version. The swap carries the tip it expects, so the broker has GitHub apply it
    // in one step, only if the branch is still there: there is no look-then-write gap left in this tool.
    assert.deepEqual(writes[2].body.parents, [main]);
    assert.deepEqual(writes[3].body, { branch: "claude/workflow", sha: "made3".padEnd(40, "0"), expected: old });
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
  // Someone moves it while the commits are being sent: the broker's lease refuses, and the branch stays as it was.
  const racing = await github({ main, "claude/workflow": old }, { replace: 409 });
  try {
    const result = await run(tool, repo, racing.url, "claude/workflow", "--replace", old);
    assert.equal(result.code, 1);
    assert.match(result.out, /broker refused replace \(409\)/);
    assert.equal(racing.calls.filter((call) => call.path === "/broker/replace").length, 1, "one attempt, never a forced retry");
    assert.ok(!racing.calls.some((call) => call.method === "PATCH"), "no unconditional write");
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

test("a file name that isn't valid UTF-8 is refused before anything is sent", async () => {
  const { repo, git, tool } = clone();
  const main = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "fix/names");
  writeFileSync(join(repo, "fine.txt"), "fine\n");
  writeFileSync(Buffer.concat([Buffer.from(`${repo}/`), Buffer.from([0x66, 0xff, 0x2e, 0x74, 0x78, 0x74])]), "odd\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Odd name");
  const api = await github({ main });
  try {
    const { code, out } = await run(tool, repo, api.url, "fix/names");
    assert.equal(code, 1);
    assert.match(out, /a file name in [0-9a-f]{7} isn't valid UTF-8/);
    assert.ok(api.calls.every((call) => call.method === "GET"), "not even the valid file was sent");
  } finally {
    api.close();
  }
});

test("UTF-8 names and messages go through byte for byte", async () => {
  const { repo, git, tool } = clone();
  const main = git("rev-parse", "HEAD");
  git("checkout", "--quiet", "-b", "fix/unicode");
  writeFileSync(join(repo, "café-日本.txt"), "ok\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "Añadir café");
  const api = await github({ main });
  try {
    const { code, out } = await run(tool, repo, api.url, "fix/unicode");
    assert.equal(code, 0, out);
    const tree = api.calls.find((call) => call.path === "/git/trees")!.body.tree as { path: string }[];
    assert.deepEqual(tree.map((entry) => entry.path), ["café-日本.txt"]);
    assert.equal((api.calls.find((call) => call.path === "/git/commits")!.body as { message: string }).message, "Añadir café\n");
  } finally {
    api.close();
  }
});

test("without the broker's address the tool changes no ref", async () => {
  const { repo, git, tool } = clone();
  git("checkout", "--quiet", "-b", "fix/x");
  writeFileSync(join(repo, "x.txt"), "x\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "x");
  const api = await github({ main: git("rev-parse", "main") });
  try {
    const result = await new Promise<{ code: number; out: string }>((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env, PUSH_BRANCH_API: api.url, GIT_TERMINAL_PROMPT: "0" };
      delete env.PUSH_BRANCH_BROKER;
      const child = spawn("node", [tool, "fix/x"], { cwd: repo, env });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (out += chunk));
      child.on("close", (code) => resolve({ code: code ?? 1, out }));
    });
    assert.equal(result.code, 1);
    assert.match(result.out, /broker isn't set up/);
    assert.ok(api.calls.every((call) => call.method === "GET"));
  } finally {
    api.close();
  }
});
