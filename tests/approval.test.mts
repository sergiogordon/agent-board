import assert from "node:assert/strict";
import { test } from "node:test";
import { accessNote, accessRules, type Allowed } from "../lib/access.ts";
import { approvalRequest, checkGrant } from "../lib/approval.ts";

type Rule = ReturnType<typeof accessRules>[string][number];

/** What the firewall does with a request: the first rule that matches decides. */
function decide(rules: Rule[] | undefined, method: string, path: string, service = ""): "signed" | "blocked" | "open" {
  const rule = (rules ?? []).find(({ match }) => {
    if (!match) return true;
    if (match.method && !match.method.includes(method)) return false;
    const regex = (match.path as { regex: string } | undefined)?.regex;
    if (regex && !new RegExp(regex.replace("(?i)", ""), regex.startsWith("(?i)") ? "i" : "").test(path)) return false;
    return (match.queryString ?? []).every(({ value }) => service === (value as { exact: string }).exact);
  });
  return !rule ? "open" : rule.response ? "blocked" : "signed";
}

const access = { github: "gh-token", vercel: "v" };
const grant = (over: Partial<Allowed> = {}): Allowed => ({ level: "changes", plan: "fix it", repo: "me/app", push: false, ...over });
const decideFor = (given: Allowed | undefined) => {
  const rules = accessRules(access, given);
  return {
    git: (method: string, path: string, service?: string) => decide(rules["github.com"], method, path, service),
    api: (method: string, path: string) => decide(rules["api.github.com"], method, path),
    vercel: (method: string, path: string, team?: string) => decide(rules["api.vercel.com"], method, path, team),
  };
};

test("reads the request an agent ends with, and nothing else", () => {
  assert.deepEqual(approvalRequest("Done.\n\nAPPROVAL NEEDED: repo=me/app project=app — push fix-login and open a PR"), { plan: "push fix-login and open a PR", repo: "me/app", project: "app" });
  assert.deepEqual(approvalRequest("**APPROVAL NEEDED:** repo=`me/app` - open an issue"), { plan: "open an issue", repo: "me/app", project: "" });
  assert.equal(approvalRequest("no approval needed here"), null);
  assert.equal(approvalRequest("```\nAPPROVAL NEEDED: repo=me/app — x\n```"), null);
});

test("only valid grants, production typed out, no production or Vercel write on the board itself", () => {
  const own = { repo: "me/agent-board", project: "prj_board" };
  const ask = (over: object) => checkGrant({ level: "changes", plan: "p", repo: "me/app", project: "", confirm: "", ...over }, own);
  assert.ok("grant" in ask({}));
  assert.ok("problem" in ask({ level: "admin" }));
  assert.ok("problem" in ask({ repo: "" }));
  assert.ok("problem" in ask({ repo: "me/.." }));
  for (const repo of ["me/agent-board.git", "Me/Agent-Board.GIT", "me/app.git"]) assert.ok("problem" in ask({ repo }), repo);
  // The board's own repository takes feature-branch work in any casing, never production.
  for (const repo of ["me/agent-board", "Me/Agent-Board"]) {
    assert.ok("grant" in ask({ repo }), repo);
    assert.ok("problem" in ask({ repo, level: "production", confirm: "prod" }), repo);
  }
  assert.ok("problem" in ask({ level: "production" }));
  assert.ok("grant" in ask({ level: "production", confirm: "prod" }));
  assert.ok("problem" in ask({ project: "app" }));
  for (const project of ["prj_board", "agent-board", ".."]) assert.ok("problem" in ask({ level: "production", confirm: "prod", project }), project);
});

test("a changes grant talks on one repository, and can't push or merge without protection", () => {
  const { git, api, vercel } = decideFor(grant());
  assert.equal(api("POST", "/repos/me/app/pulls"), "signed");
  assert.equal(api("POST", "/repos/Me/App/issues/4/comments"), "signed");
  assert.equal(api("PUT", "/repos/me/app/pulls/4/merge"), "blocked");
  assert.equal(api("PATCH", "/repos/me/app/git/refs/heads/main"), "blocked");
  assert.equal(api("PUT", "/repos/me/app/contents/a.ts"), "blocked");
  assert.equal(api("POST", "/repos/me/app/pulls/4/reviews"), "blocked");
  assert.equal(api("POST", "/repos/me/other/pulls"), "blocked");
  assert.equal(api("POST", "/repos/me/app-two/pulls"), "blocked");
  assert.equal(git("POST", "/me/app.git/git-receive-pack"), "blocked");
  assert.equal(vercel("POST", "/v10/projects/app/env"), "blocked");
});

test("raw git push is for production only, even if a changes grant says push", () => {
  const { git } = decideFor(grant({ push: true }));
  assert.equal(git("GET", "/me/app.git/info/refs", "git-receive-pack"), "blocked");
  assert.equal(git("POST", "/me/app.git/git-receive-pack"), "blocked");
  assert.equal(git("POST", "/me/app/git-receive-pack"), "blocked");
});

test("push opens for the approved repository only", () => {
  const { git, api } = decideFor(grant({ level: "production", push: true }));
  assert.equal(git("GET", "/me/app.git/info/refs", "git-receive-pack"), "signed");
  assert.equal(git("POST", "/me/app.git/git-receive-pack"), "signed");
  assert.equal(git("POST", "/me/app/git-receive-pack"), "signed");
  assert.equal(git("POST", "/me/other.git/git-receive-pack"), "blocked");
  assert.equal(git("POST", "/me/app.git.evil/git-receive-pack"), "blocked");
  assert.equal(git("POST", "/me/app.git/../other.git/git-receive-pack"), "blocked");
  assert.equal(api("POST", "/repos/me/other/git/refs"), "blocked");
});

test("production ships, but never touches settings or secrets", () => {
  const { api, vercel } = decideFor(grant({ level: "production", project: "app", projectId: "prj_app", teamId: "team_1", push: true }));
  assert.equal(api("PUT", "/repos/me/app/pulls/4/merge"), "signed");
  assert.equal(api("PATCH", "/repos/me/app/git/refs/heads/main"), "signed");
  assert.equal(api("PUT", "/repos/me/app/contents/.github/x.yml"), "signed");
  for (const [method, path] of [["PATCH", "/repos/me/app"], ["DELETE", "/repos/me/app"], ["POST", "/repos/me/app/hooks"], ["PUT", "/repos/me/app/collaborators/x"], ["PUT", "/repos/me/app/actions/secrets/A"], ["PUT", "/repos/me/app/branches/main/protection"], ["POST", "/repos/me/app/rulesets"], ["PUT", "/repos/me/app/contents/../../other/contents/a"], ["PATCH", "/repos/me/app/git/refs/%2e%2e/x"], ["POST", "/graphql"]]) {
    assert.equal(api(method, path), "blocked", path);
  }
  assert.equal(vercel("POST", "/v10/projects/prj_app/env", "team_1"), "signed");
  assert.equal(vercel("DELETE", "/v9/projects/prj_app/env/abc", "team_1"), "signed");
  assert.equal(vercel("POST", "/v10/projects/prj_app/promote/dpl_1", "team_1"), "signed");
  assert.equal(vercel("GET", "/v10/projects/prj_app/env", "team_1"), "blocked");
  for (const [method, path] of [["DELETE", "/v9/projects/prj_app"], ["PATCH", "/v9/projects/prj_app"], ["POST", "/v10/projects/other/env"], ["POST", "/v13/deployments"], ["POST", "/v3/user/tokens"], ["PATCH", "/v1/projects/prj_app/protection-bypass"], ["POST", "/v10/projects/prj_app/env/../../other/env"]]) {
    assert.equal(vercel(method, path, "team_1"), "blocked", path);
  }
});

test("a Vercel grant is held to the project's id and team, never its name", () => {
  const bound = { level: "production" as const, project: "app", projectId: "prj_app", teamId: "team_1", push: true };
  const { vercel } = decideFor(grant(bound));
  // The name, which can be renamed or reused, opens nothing.
  assert.equal(vercel("POST", "/v10/projects/app/env", "team_1"), "blocked");
  // Another team's request, or one that names no team, isn't the grant's.
  assert.equal(vercel("POST", "/v10/projects/prj_app/env", "team_2"), "blocked");
  assert.equal(vercel("POST", "/v10/projects/prj_app/env"), "blocked");
  assert.equal(vercel("POST", "/v10/projects/prj_other/env", "team_1"), "blocked");
  // A grant that was never bound to ids opens nothing on Vercel.
  const unbound = decideFor(grant({ level: "production", project: "app", push: true })).vercel;
  assert.equal(unbound("POST", "/v10/projects/app/env", "team_1"), "blocked");
  assert.equal(unbound("POST", "/v10/projects/prj_app/env", "team_1"), "blocked");
  assert.match(accessNote(access, grant(bound)), /id prj_app[\s\S]*teamId=team_1[\s\S]*not its name/);
});

test("the prompt says how to ask, and what was approved", () => {
  assert.match(accessNote(access), /APPROVAL NEEDED: repo=owner\/name/);
  assert.match(accessNote(access, grant()), /approved this[\s\S]*Pushing code is blocked/);
  assert.doesNotMatch(accessNote(access, grant()), /APPROVAL NEEDED/);
});
