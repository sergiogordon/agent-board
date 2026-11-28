/**
 * The tool an approved job runs to send its commits when it can't `git push`: GitHub doesn't guard the main branch of
 * a private repository on a free plan, and a push can land on any branch, so the firewall refuses pushes there. This
 * sends the same commits through GitHub's API, which the firewall can hold to branches other than main (see
 * `branchRules` in access.ts). The firewall is what keeps main safe; this file is only the convenient way through.
 *
 * Kept as text with no template placeholders, so it can be written into the sandbox as is. Usage, inside a clone:
 *   push-branch <branch>                  creates the branch, or moves it forward
 *   push-branch <branch> --replace <sha>  replaces it, after a rebase, only while its tip is still <sha>
 * It reads the sign-in from `gh auth token`. `GH_TOKEN` and `PUSH_BRANCH_API` replace them, for tests.
 */
export const PUSH_BRANCH_SCRIPT = String.raw`#!/usr/bin/env node
"use strict";
const { execFileSync } = require("node:child_process");

const API = (process.env.PUSH_BRANCH_API || "https://api.github.com").replace(/\/$/, "");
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
  let token = process.env.GH_TOKEN || "";
  if (!token) {
    try {
      token = execFileSync("gh", ["auth", "token", "--hostname", "github.com"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {}
  }
  if (!token) stop("not signed in to GitHub");

  async function api(method, path, body) {
    const response = await fetch(API + "/repos/" + repo + path, {
      method,
      headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "content-type": "application/json" },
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

  const sent = new Map();
  for (const commit of commits) {
    const parent = git(["rev-parse", commit + "^"]);
    const remoteParent = sent.get(parent) || parent;
    const parentTree = sent.has(parent) ? sent.get(parent + "^{tree}") : git(["rev-parse", parent + "^{tree}"]);
    const raw = git(["diff-tree", "-r", "-z", "--no-renames", "--raw", parent, commit], true).toString("latin1").split("\0");
    const tree = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const head = raw[i];
      if (!head) {
        i -= 1;
        continue;
      }
      const [oldMode, newMode, , newSha, status] = head.slice(1).split(" ");
      const path = Buffer.from(raw[i + 1], "latin1").toString("utf8");
      if (newMode === "160000" || oldMode === "160000") stop("submodules can't be sent this way (" + path + ")");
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
  if (replacing) {
    // GitHub's API can't make the swap conditional, so look once more just before it: this narrows the gap to a moment.
    const now = await api("GET", "/git/ref/heads/" + branch);
    if (!now || now.object.sha !== existing.object.sha) stop(branch + " changed while sending; nothing was replaced. Fetch it and look before trying again");
    await api("PATCH", "/git/refs/heads/" + branch, { sha: head, force: true });
  } else if (existing) await api("PATCH", "/git/refs/heads/" + branch, { sha: head, force: false });
  else await api("POST", "/git/refs", { ref: "refs/heads/" + branch, sha: head });
  try {
    git(["fetch", "--quiet", "origin", branch]);
  } catch {}
  const done = replacing ? "Replaced " + branch + " (was " + existing.object.sha.slice(0, 7) + ") with " : "Sent ";
  process.stdout.write(done + commits.length + " commit" + (commits.length === 1 ? "" : "s") + (replacing ? "" : " to " + branch) + " (" + head.slice(0, 7) + ").\n");
}

main().catch((error) => stop(error && error.message ? error.message : String(error)));
`;
