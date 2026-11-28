import assert from "node:assert/strict";
import { test } from "node:test";
import { accessNote, accessRules, mayAccess } from "../lib/access.ts";

type Rule = ReturnType<typeof accessRules>[string][number];

/** The firewall's RE2 pattern as a JavaScript one: a leading `(?i)` becomes the `i` flag. */
const regex = (pattern: string) => (pattern.startsWith("(?i)") ? new RegExp(pattern.slice(4), "i") : new RegExp(pattern));

/** What the firewall does with a request: the first rule that matches decides; with none, it passes unsigned. */
function decide(rules: Rule[] | undefined, method: string, url: string): "signed" | "blocked" | "open" {
  const { pathname, searchParams } = new URL(url, "https://x");
  const rule = (rules ?? []).find(({ match }) => {
    if (!match) return true;
    const path = match.path as { regex: string } | undefined;
    if (match.method && !match.method.includes(method)) return false;
    if (path && !regex(path.regex).test(pathname)) return false;
    return (match.queryString ?? []).every(({ key, value }) => searchParams.get((key as { exact: string }).exact) === (value as { exact: string }).exact);
  });
  return !rule ? "open" : rule.response ? "blocked" : "signed";
}

const rules = accessRules({ github: true, vercel: "vc-token" });
const github = (method: string, url: string) => decide(rules["github.com"], method, url);
const vercel = (method: string, url: string) => decide(rules["api.vercel.com"], method, url);

test("GitHub can be read and cloned, never written", () => {
  assert.equal(github("GET", "/o/r.git/info/refs?service=git-upload-pack"), "signed");
  assert.equal(github("POST", "/o/r.git/git-upload-pack"), "signed");
  assert.equal(github("GET", "/o/r.git/info/refs?service=git-receive-pack"), "blocked");
  assert.equal(github("POST", "/o/r.git/git-receive-pack"), "blocked");
  assert.equal(github("POST", "/o/r.git/info/lfs/objects/batch"), "blocked");
  assert.equal(decide(rules["api.github.com"], "GET", "/repos/o/r"), "signed");
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(decide(rules["api.github.com"], method, "/repos/o/r/issues"), "blocked");
});

test("Vercel gives deployments and logs, and nothing that can carry secrets", () => {
  for (const url of ["/v6/deployments?projectId=prj_1", "/v13/deployments/dpl_1", "/v13/deployments/my-app-abc.vercel.app", "/v3/deployments/dpl_1/events", "/v1/projects/prj_1/deployments/dpl_1/runtime-logs"]) {
    assert.equal(vercel("GET", url), "signed", url);
  }
  for (const url of ["/v9/projects", "/v9/projects/prj_1", "/v10/projects/prj_1/env?decrypt=true", "/v1/env", "/v6/deployments/dpl_1/files", "/v13/deployments/..", "/v2/user", "/v5/user/tokens"]) {
    assert.equal(vercel("GET", url), "blocked", url);
  }
  assert.equal(vercel("POST", "/v13/deployments"), "blocked");
  assert.equal(vercel("DELETE", "/v13/deployments/dpl_1"), "blocked");
});

test("with access, package and download hosts take nothing in", () => {
  assert.equal(decide(rules["registry.npmjs.org"], "GET", "/react"), "open");
  assert.equal(decide(rules["registry.npmjs.org"], "PUT", "/my-package"), "blocked");
});

test("every job is held to reading GitHub, signed in or not, and only chosen agents get Vercel", () => {
  const none = accessRules({});
  assert.equal(none["api.vercel.com"], undefined);
  assert.equal(decide(none["github.com"], "POST", "/o/r.git/git-receive-pack"), "blocked");
  assert.equal(decide(none["api.github.com"], "POST", "/graphql"), "blocked");
  // Signing in is something only the owner's script can do, between jobs.
  assert.equal(decide(none["github.com"], "POST", "/login/device/code"), "blocked");
  // Reads pass without the firewall holding or adding any GitHub sign-in.
  assert.doesNotMatch(JSON.stringify([none["github.com"], none["api.github.com"]]), /authorization/i);
  assert.ok(["codex", "claude", "gemini", "deepseek"].every((agent) => mayAccess(agent, {})) && !mayAccess("grok", {}));
  assert.ok(mayAccess("gemini", { ACCESS_AGENTS: "codex, gemini" }) && !mayAccess("claude", { ACCESS_AGENTS: "codex, gemini" }));
  assert.match(accessNote({}), /no GitHub, cloud or other logins/);
  assert.match(accessNote({ github: true }), /can.t change them[\s\S]*signed in here[\s\S]*Vercel: no access/);
});

test("an approved change on a repository with an unguarded main sends commits to other branches through the API", () => {
  const grant = { level: "changes" as const, plan: "fix", repo: "o/r", push: false, branches: { main: "main" } };
  const approved = accessRules({ github: true }, grant);
  const api = (method: string, url: string) => decide(approved["api.github.com"], method, url);
  for (const kind of ["blobs", "trees", "commits"]) assert.equal(api("POST", `/repos/o/r/git/${kind}`), "signed", kind);
  assert.equal(api("POST", "/repos/O/R/git/refs"), "signed");
  for (const branch of ["fix/audit", "claude/community-manager-workflow", "v1.2"]) assert.equal(api("PATCH", `/repos/o/r/git/refs/heads/${branch}`), "signed", branch);
  // Main can't be moved or deleted, however it's spelled.
  for (const url of ["/repos/o/r/git/refs/heads/main", "/repos/o/r/git/refs/heads/MAIN", "/repos/o/r/git/refs/heads/main/", "/repos/o/r/git/refs/heads/ma%69n", "/repos/o/r/git/refs/heads//main", "/repos/o/r/git/refs/heads/./main", "/repos/o/r/git/refs/heads/x/../main"]) {
    for (const method of ["PATCH", "POST", "DELETE"]) assert.equal(api(method, url), "blocked", `${method} ${url}`);
  }
  // Nothing can be deleted, and the shortcuts that change a branch's files or merge stay closed.
  assert.equal(api("DELETE", "/repos/o/r/git/refs/heads/fix/audit"), "blocked");
  assert.equal(api("PUT", "/repos/o/r/contents/server/audit.ts"), "blocked");
  assert.equal(api("PUT", "/repos/o/r/pulls/1/merge"), "blocked");
  assert.equal(api("POST", "/repos/o/r/merges"), "blocked");
  assert.equal(api("POST", "/repos/o/r/git/tags"), "blocked");
  // Only the approved repository.
  assert.equal(api("POST", "/repos/o/other/git/commits"), "blocked");
  assert.equal(api("PATCH", "/repos/o/other/git/refs/heads/fix"), "blocked");
  // Opening the pull request still works, and git push stays closed.
  assert.equal(api("POST", "/repos/o/r/pulls"), "signed");
  assert.equal(decide(approved["github.com"], "POST", "/o/r.git/git-receive-pack"), "blocked");
  assert.match(accessNote({ github: true }, grant), /push-branch <branch>[\s\S]*Any branch but main/);
});

test("the API route opens only for a change grant that names a main branch", () => {
  const post = (grant: Parameters<typeof accessRules>[1]) => decide(accessRules({ github: true }, grant)["api.github.com"], "POST", "/repos/o/r/git/commits");
  assert.equal(post(undefined), "blocked");
  assert.equal(post({ level: "changes", plan: "fix", repo: "o/r", push: false }), "blocked");
  assert.equal(post({ level: "changes", plan: "fix", repo: "o/r", push: true }), "blocked");
  assert.match(accessNote({ github: true }, { level: "changes", plan: "fix", repo: "o/r", push: false }), /Pushing code is blocked/);
  // A guarded main keeps the plain git push.
  const guarded = accessRules({ github: true }, { level: "changes", plan: "fix", repo: "o/r", push: true });
  assert.equal(decide(guarded["github.com"], "POST", "/o/r.git/git-receive-pack"), "signed");
});
