import assert from "node:assert/strict";
import { test } from "node:test";
import { accessNote, accessRules, mayAccess } from "../lib/access.ts";

type Rule = ReturnType<typeof accessRules>[string][number];

/** What the firewall does with a request: the first rule that matches decides; with none, it passes unsigned. */
function decide(rules: Rule[] | undefined, method: string, url: string): "signed" | "blocked" | "open" {
  const { pathname, searchParams } = new URL(url, "https://x");
  const rule = (rules ?? []).find(({ match }) => {
    if (!match) return true;
    const path = match.path as { regex: string } | undefined;
    if (match.method && !match.method.includes(method)) return false;
    if (path && !new RegExp(path.regex).test(pathname)) return false;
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
