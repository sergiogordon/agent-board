import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeDelegate, inDelegateScope } from "../lib/delegated-approval.ts";

const delegateToken = "d".repeat(40);
const intakeToken = "i".repeat(40);
const env = {
  INTAKE_TOKEN: intakeToken,
  CHIEF_OF_STAFF_APPROVAL_TOKEN: delegateToken,
  CHIEF_OF_STAFF_APPROVAL_REPOS: "sergiogordon/NodeHub, sergiogordon/ccv-website",
  BOARD_PROFILE: "serg",
};
const bearer = (token: string) => `Bearer ${token}`;

test("the job-submission token no longer authenticates approval list, detail or decision guards", () => {
  assert.deepEqual(authorizeDelegate(bearer(intakeToken), env), { status: 401 });
  assert.deepEqual(authorizeDelegate(null, env), { status: 401 });
  assert.deepEqual(authorizeDelegate(bearer("wrong"), env), { status: 401 });
  const result = authorizeDelegate(bearer(delegateToken), env);
  assert.ok("delegate" in result);
  assert.deepEqual(result.delegate.who, { by: "Chief of Staff (delegate)", via: "Grok chat" });
});

test("missing, shared and malformed approval configuration never enables delegation", () => {
  for (const override of [
    { CHIEF_OF_STAFF_APPROVAL_TOKEN: undefined },
    { CHIEF_OF_STAFF_APPROVAL_TOKEN: "short" },
    { CHIEF_OF_STAFF_APPROVAL_TOKEN: ` ${intakeToken} ` },
    { CHIEF_OF_STAFF_APPROVAL_REPOS: undefined },
    { CHIEF_OF_STAFF_APPROVAL_REPOS: "sergiogordon/*" },
    { CHIEF_OF_STAFF_APPROVAL_REPOS: "sergiogordon/NodeHub," },
  ]) {
    assert.deepEqual(authorizeDelegate(bearer(delegateToken), { ...env, ...override }), { status: 503 });
  }
});

test("a delegate cannot decide a production, unlisted, or self-targeted request", () => {
  const result = authorizeDelegate(bearer(delegateToken), { ...env, CHIEF_OF_STAFF_APPROVAL_REPOS: `${env.CHIEF_OF_STAFF_APPROVAL_REPOS},sergiogordon/agent-board` });
  assert.ok("delegate" in result);
  const own = "sergiogordon/agent-board";
  const routine = { plan: "open a PR", repo: "SERGIOGORDON/NodeHub", project: "" };
  assert.equal(inDelegateScope(result.delegate, routine, own), true);
  for (const request of [
    { ...routine, project: "nodehub" },
    { ...routine, repo: "other/NodeHub" },
    { ...routine, repo: own },
    { ...routine, repo: "" },
  ]) assert.equal(inDelegateScope(result.delegate, request, own), false);
  assert.equal(inDelegateScope(result.delegate, routine, ""), false);
});
