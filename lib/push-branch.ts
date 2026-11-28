/**
 * The tool an approved job runs to send its commits when it can't `git push`: GitHub doesn't guard the main branch of
 * a private repository on a free plan, and a push can land on any branch, so the firewall refuses pushes there. This
 * sends the same commits through GitHub's API, and changes the branch through the site's broker (lib/broker.ts), which
 * allows only branches other than main and does the replace atomically. The firewall and the broker are what keep main
 * and the tags safe; this file is only the convenient way through.
 *
 * Kept as text with no template placeholders, so it can be written into the sandbox as is. Usage, inside a clone:
 *   push-branch <branch>                  creates the branch, or moves it forward
 *   push-branch <branch> --replace <sha>  replaces it, after a rebase, only while its tip is still <sha>
 * It holds no credential: the sandbox's firewall signs the API calls, and `PUSH_BRANCH_BROKER` (set by the job) is the
 * broker's address for this job, ticket included. `PUSH_BRANCH_API` replaces GitHub's address, for tests.
 */
export const PUSH_BRANCH_SCRIPT = String.raw`#!/usr/bin/env node
"use strict";
const { execFileSync } = require("node:child_process");

const API = (process.env.PUSH_BRANCH_API || "https://api.github.com").replace(/\/$/, "");
const BROKER = (process.env.PUSH_BRANCH_BROKER || "").replace(/\/$/, "");
const BRANCH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const USAGE = "usage: push-branch <branch> [--replace <sha of the branch's tip you fetched>]";

function stop(message) {
  process.stderr.write("push-branch: " + message + "\n");
  process.exit(1);
}
function git(args, binary) {
  const out = execFileSync("git", args, { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  return binary ? out : out.toString("utf8").trim();
}
function ok(args) {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const branch = process.argv[2];
  const flag = process.argv[3];
  if (!branch || (flag !== undefined && flag !== "--replace") || process.argv.length !== (flag ? 5 : 3)) stop(USAGE);
  // The tip you fetched and rebased away from. Replacing only while the branch is still there means nothing
  // anyone added since is thrown away without you having seen it.
  const lease = flag ? process.argv[4].toLowerCase() : null;
  if (lease !== null && !/^[0-9a-f]{7,40}$/.test(lease)) stop("--replace needs the commit the branch points at now, such as ae4ed6b");
  if (!BRANCH.test(branch) || branch.endsWith(".lock") || branch.includes("..")) stop("use a plain branch name, such as fix/audit-log");

  const remote = git(["config", "--get", "remote.origin.url"]);
  const found = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote);
  if (!found) stop("origin isn't a GitHub repository");
  const repo = found[1];
  if (!BROKER) stop("the site's broker isn't set up for this job, so branches can't be changed");

  async function api(method, path, body) {
    const response = await fetch(API + "/repos/" + repo + path, {
      method,
      headers: { accept: "application/vnd.github+json", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (response.status === 404 && method === "GET") return null;
    if (!response.ok) stop(method + " " + path + " answered " + response.status + ": " + text.slice(0, 300));
    return text ? JSON.parse(text) : {};
  }

  const info = await api("GET", "");
  const mainBranch = info && info.default_branch;
  if (!mainBranch) stop("can't read the repository");
  if (branch === mainBranch) stop("can't send to " + mainBranch + ": pick another branch and open a pull request");

  // Ref changes go to the broker, which holds the credential and checks each one.
  async function broker(op, body) {
    const response = await fetch(BROKER + "/" + op, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) stop("the broker refused " + op + " (" + response.status + "): " + text.slice(0, 300));
  }

  const existing = await api("GET", "/git/ref/heads/" + branch);
  if (lease !== null) {
    if (!existing) stop(branch + " doesn't exist, so there's nothing to replace; run without --replace");
    if (!existing.object.sha.startsWith(lease)) stop(branch + " is at " + existing.object.sha.slice(0, 7) + ", not " + lease.slice(0, 7) + ": someone changed it, so fetch it and look before replacing");
  }
  // When replacing, the old tip needn't be here or in your history: your commits are sent on top of main.
  const replacing = lease !== null && !(ok(["cat-file", "-e", existing.object.sha + "^{commit}"]) && ok(["merge-base", "--is-ancestor", existing.object.sha, "HEAD"]));
  const start = existing && !replacing ? existing.object.sha : (await api("GET", "/git/ref/heads/" + mainBranch)).object.sha;
  if (!ok(["cat-file", "-e", start + "^{commit}"])) {
    try {
      git(["fetch", "--quiet", "origin", existing && !replacing ? branch : mainBranch]);
    } catch {}
    if (!ok(["cat-file", "-e", start + "^{commit}"])) stop("can't find " + start.slice(0, 7) + " here; fetch origin first");
  }

  let base = start;
  if (!ok(["merge-base", "--is-ancestor", start, "HEAD"])) {
    if (existing && !replacing) stop(branch + " has commits you don't have; fetch it and rebase onto origin/" + branch + " first, or, to replace it after a rebase, run push-branch " + branch + " --replace " + start.slice(0, 7));
    base = git(["merge-base", start, "HEAD"]);
    if (!base) stop("your commits don't share history with " + mainBranch);
  }
  if (git(["rev-list", "--min-parents=2", base + "..HEAD"])) stop("merge commits can't be sent this way; rebase first");
  const commits = git(["rev-list", "--reverse", base + "..HEAD"]).split("\n").filter(Boolean);
  if (replacing && commits.length === 0) stop("you have no commits beyond " + mainBranch + ", so replacing would empty " + branch);
  if (existing && !replacing && commits.length === 0) {
    process.stdout.write(branch + " is already up to date.\n");
    return;
  }

  // Every commit is read before anything is sent, so one that can't be sent faithfully stops the whole thing first.
  // GitHub's API takes paths and messages as JSON text, which can't carry bytes that aren't UTF-8; sending them
  // decoded would quietly rename the file or alter the message, so they are refused.
  const utf8 = (bytes, what) => {
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) stop(what + " isn't valid UTF-8, which GitHub's API can't carry: rename it or amend the commit (" + JSON.stringify(bytes.toString("latin1")).slice(0, 80) + ")");
    return text;
  };
  const changes = new Map();
  for (const commit of commits) {
    const parent = git(["rev-parse", commit + "^"]);
    const raw = git(["diff-tree", "-r", "-z", "--no-renames", "--raw", parent, commit], true).toString("latin1").split("\0");
    const found = [];
    for (let i = 0; i < raw.length; i += 2) {
      const head = raw[i];
      if (!head) continue;
      const [oldMode, newMode, , newSha, status] = head.slice(1).split(" ");
      const path = utf8(Buffer.from(raw[i + 1], "latin1"), "a file name in " + commit.slice(0, 7));
      if (newMode === "160000" || oldMode === "160000") stop("submodules can't be sent this way (" + path + ")");
      found.push({ path, oldMode, newMode, newSha, status });
    }
    changes.set(commit, found);
    utf8(git(["cat-file", "commit", commit], true), "commit " + commit.slice(0, 7));
  }

  const sent = new Map();
  for (const commit of commits) {
    const parent = git(["rev-parse", commit + "^"]);
    const remoteParent = sent.get(parent) || parent;
    const parentTree = sent.has(parent) ? sent.get(parent + "^{tree}") : git(["rev-parse", parent + "^{tree}"]);
    const tree = [];
    for (const { path, oldMode, newMode, newSha, status } of changes.get(commit)) {
      if (status === "D") {
        tree.push({ path, mode: oldMode, type: "blob", sha: null });
        continue;
      }
      const content = git(["cat-file", "blob", newSha], true).toString("base64");
      const blob = await api("POST", "/git/blobs", { content, encoding: "base64" });
      tree.push({ path, mode: newMode, type: "blob", sha: blob.sha });
    }
    const madeTree = await api("POST", "/git/trees", { base_tree: parentTree, tree });
    const body = git(["cat-file", "commit", commit], true).toString("utf8");
    const split = body.indexOf("\n\n");
    const message = split === -1 ? "" : body.slice(split + 2);
    const field = (format) => git(["log", "-1", "--format=" + format, commit]);
    const made = await api("POST", "/git/commits", {
      message,
      tree: madeTree.sha,
      parents: [remoteParent],
      author: { name: field("%an"), email: field("%ae"), date: field("%aI") },
      committer: { name: field("%cn"), email: field("%ce"), date: field("%cI") },
    });
    sent.set(commit, made.sha);
    sent.set(commit + "^{tree}", madeTree.sha);
  }

  const head = commits.length ? sent.get(commits[commits.length - 1]) : base;
  if (replacing) await broker("replace", { branch, sha: head, expected: existing.object.sha });
  else if (existing) await broker("update", { branch, sha: head });
  else await broker("create", { ref: "refs/heads/" + branch, sha: head });
  try {
    git(["fetch", "--quiet", "origin", branch]);
  } catch {}
  const done = replacing ? "Replaced " + branch + " (was " + existing.object.sha.slice(0, 7) + ") with " : "Sent ";
  process.stdout.write(done + commits.length + " commit" + (commits.length === 1 ? "" : "s") + (replacing ? "" : " to " + branch) + " (" + head.slice(0, 7) + ").\n");
}

main().catch((error) => stop(error && error.message ? error.message : String(error)));
`;
