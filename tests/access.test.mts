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

const rules = accessRules({ github: "gh-token", vercel: "vc-token" });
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
  assert.match(accessNote({ github: "gh-token" }), /can.t change them[\s\S]*signed outside the sandbox, so send no token[\s\S]*Vercel: no access/);
});

const broker = { host: "board.example", ticket: "tkt.sig" };
const approvedGrant = { level: "changes" as const, plan: "fix", repo: "o/r", push: false, branches: { main: "main", broker } };

test("an approved change sends commits through the API and moves refs only through the broker", () => {
  const approved = accessRules({ github: "gh-token" }, approvedGrant);
  const api = (method: string, url: string) => decide(approved["api.github.com"], method, url);
  for (const kind of ["blobs", "trees", "commits"]) assert.equal(api("POST", `/repos/o/r/git/${kind}`), "signed", kind);
  // The sandbox can't touch a ref itself, so it can't create a tag or force a move: the body decides that, and only the broker reads it.
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    for (const url of ["/repos/o/r/git/refs", "/repos/O/R/git/refs", "/repos/o/r/git/refs/heads/fix/audit", "/repos/o/r/git/refs/tags/v1", "/repos/o/r/git/refs/heads/main", "/repos/o/r/git/refs/heads/ma%69n", "/repos/o/r/git/refs/heads/x/../main"]) {
      assert.equal(api(method, url), "blocked", `${method} ${url}`);
    }
  }
  // Nothing can be deleted, and the shortcuts that change files, tags, releases or merge stay closed.
  assert.equal(api("DELETE", "/repos/o/r/git/commits/abc"), "blocked");
  for (const [method, url] of [["PUT", "/repos/o/r/contents/server/audit.ts"], ["PUT", "/repos/o/r/pulls/1/merge"], ["POST", "/repos/o/r/merges"], ["POST", "/repos/o/r/git/tags"], ["POST", "/repos/o/r/releases"], ["POST", "/repos/o/r/actions/workflows/x.yml/dispatches"]]) {
    assert.equal(api(method, url), "blocked", url);
  }
  // Only the approved repository.
  assert.equal(api("POST", "/repos/o/other/git/commits"), "blocked");
  // Opening the pull request still works, and git push stays closed.
  assert.equal(api("POST", "/repos/o/r/pulls"), "signed");
  assert.equal(decide(approved["github.com"], "POST", "/o/r.git/git-receive-pack"), "blocked");
  assert.match(accessNote({ github: "gh-token" }, approvedGrant), /push-branch <branch>[\s\S]*never tags/);
});

test("the broker is reachable for this job's ticket only, and only for the three ref operations", () => {
  const host = (grant: Parameters<typeof accessRules>[1]) => accessRules({ github: "gh-token" }, grant)["board.example"];
  const rules = host(approvedGrant);
  for (const op of ["create", "update", "replace"]) assert.equal(decide(rules, "POST", `/api/broker/${op}`), "signed", op);
  for (const [method, url] of [["GET", "/api/broker/create"], ["POST", "/api/broker/tkt.sig/create"], ["POST", "/api/broker/delete"], ["POST", "/api/broker/create/x"], ["POST", "/api/state"], ["POST", "/"]]) {
    assert.equal(decide(rules, method, url), "blocked", `${method} ${url}`);
  }
  // No broker for a job without a changes grant on a repository, or for production, which has raw push.
  assert.equal(host(undefined), undefined);
  assert.equal(host({ ...approvedGrant, level: "production", push: true }), undefined);
  assert.equal(host({ level: "changes", plan: "fix", repo: "o/r", push: false }), undefined);
});

test("the site's tokens are added by the firewall, never held in the sandbox", () => {
  const rules = accessRules({ github: "ghs_secret" }, approvedGrant);
  const headers = (host: string, method: string, url: string) => {
    const rule = rules[host].find(({ match }) => !match || (!match.queryString && (!match.method || match.method.includes(method)) && (!match.path || new RegExp((match.path as { regex: string }).regex.replace(/^\(\?i\)/, ""), "i").test(url))));
    return rule?.transform?.[0]?.headers;
  };
  assert.equal(headers("api.github.com", "GET", "/repos/o/r")?.authorization, "Bearer ghs_secret");
  assert.equal(headers("api.github.com", "POST", "/repos/o/r/pulls")?.authorization, "Bearer ghs_secret");
  assert.equal(headers("github.com", "GET", "/o/r.git/HEAD")?.authorization, `Basic ${Buffer.from("x-access-token:ghs_secret").toString("base64")}`);
  // Hosts that only download get nothing, and neither does the broker's host.
  assert.equal(JSON.stringify(rules["registry.npmjs.org"]).includes("ghs_secret"), false);
  assert.equal(JSON.stringify(rules["board.example"]).includes("ghs_secret"), false);
});

test("a changes grant can't git push, whatever GitHub guards; the broker's setup decides the rest", () => {
  const post = (grant: Parameters<typeof accessRules>[1]) => decide(accessRules({ github: "gh-token" }, grant)["api.github.com"], "POST", "/repos/o/r/git/commits");
  assert.equal(post(undefined), "blocked");
  assert.equal(post({ level: "changes", plan: "fix", repo: "o/r", push: false }), "blocked");
  assert.equal(post({ level: "changes", plan: "fix", repo: "o/r", push: true }), "blocked");
  assert.match(accessNote({ github: "gh-token" }, { level: "changes", plan: "fix", repo: "o/r", push: false }), /Pushing code is blocked/);
  const pushing = accessRules({ github: "gh-token" }, { level: "changes", plan: "fix", repo: "o/r", push: true });
  assert.equal(decide(pushing["github.com"], "POST", "/o/r.git/git-receive-pack"), "blocked");
  const production = accessRules({ github: "gh-token" }, { level: "production", plan: "ship", repo: "o/r", push: true });
  assert.equal(decide(production["github.com"], "POST", "/o/r.git/git-receive-pack"), "signed");
});

test("blob, tree and commit writes carry the installation token, and the ticket travels as a header, not in a path", () => {
  const rules = accessRules({ github: "ghs_secret" }, { ...approvedGrant, branches: { main: "main", broker: { host: "board.example", ticket: "tkt.sig", bypass: "byp" } } });
  const headers = (host: string, method: string, url: string) => {
    const rule = rules[host].find(({ match }) => !match || ((!match.method || match.method.includes(method)) && (!match.path || new RegExp((match.path as { regex: string }).regex.replace(/^\(\?i\)/, ""), "i").test(url))));
    return rule?.transform?.[0]?.headers;
  };
  for (const kind of ["blobs", "trees", "commits"]) assert.equal(headers("api.github.com", "POST", `/repos/o/r/git/${kind}`)?.authorization, "Bearer ghs_secret", kind);
  const sent = headers("board.example", "POST", "/api/broker/replace");
  assert.equal(sent?.["x-agent-board-ticket"], "tkt.sig");
  assert.equal(sent?.["x-vercel-protection-bypass"], "byp");
  assert.equal(sent?.authorization, undefined, "no GitHub token goes to the broker's host");
  assert.doesNotMatch(JSON.stringify(rules["board.example"].map(({ match }) => match)), /tkt/);
});

test("the Vercel examples keep the team id, for rollback as for the others", () => {
  const note = accessNote({ vercel: "v" }, { level: "production", plan: "x", project: "p", projectId: "prj_1", teamId: "team_9", push: false });
  assert.match(note, /rollback\/\{deploymentId\}\?teamId=team_9/);
  assert.match(note, /promote\/\{deploymentId\}\?teamId=team_9/);
});

test("round PR writes require the branch broker", () => {
  const rules = accessRules({ github: "token" }, { ...approvedGrant, round: { asked: "a", branch: "fix/a" } });
  for (const [method,path] of [["POST","pulls"],["PATCH","pulls/1"],["PUT","pulls/1/merge"],["POST","issues/1/comments"],["POST","actions/workflows/a/dispatches"]])
    assert.equal(decide(rules["api.github.com"], method, "/repos/o/r/" + path), "blocked");
  assert.equal(decide(rules[broker.host], "POST", "/api/broker/pull"), "signed");
});
