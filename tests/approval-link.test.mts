import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { type Assertion, challengeFor, linkSetup, linkUrl, readAssertion, readLink, readPasskeys, reviewPurpose, scopeHash, signLink, verifyAssertion } from "../lib/approval-link.ts";

const SECRET = "s".repeat(40);
const HOST = "bots.example.com";
const now = Date.parse("2026-11-28T16:00:00Z");

test("a link names one request, is signed, and stops working after two hours or with the request", () => {
  const token = signLink({ id: "msg_1", thread: "msg_0", plan: "Fix the audit log", repo: "o/r", project: "" }, SECRET, now);
  const read = readLink(token, SECRET, now + 60_000);
  assert.ok("link" in read);
  assert.deepEqual([read.link.id, read.link.thread, read.link.scope], ["msg_1", "msg_0", scopeHash({ plan: "Fix the audit log", repo: "o/r", project: "" })]);
  assert.deepEqual(readLink(token, SECRET, now + 2 * 3_600_000 + 1000), { problem: "expired" });
  const short = signLink({ id: "msg_1", thread: "msg_0", plan: "x", repo: "o/r", project: "", expiresAt: new Date(now + 600_000).toISOString() }, SECRET, now);
  assert.deepEqual(readLink(short, SECRET, now + 601_000), { problem: "expired" });
  assert.equal(linkUrl("https://bots.example.com/", token), `https://bots.example.com/approve/${token}`);
});

test("a link can't be forged or changed", () => {
  const token = signLink({ id: "msg_1", thread: "msg_0", plan: "Fix", repo: "o/r", project: "" }, SECRET, now);
  assert.deepEqual(readLink(token, "t".repeat(40), now), { problem: "invalid" });
  const [payload, signature] = token.split(".");
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), id: "msg_2" })).toString("base64url");
  assert.deepEqual(readLink(`${other}.${signature}`, SECRET, now), { problem: "invalid" });
  for (const bad of [undefined, "", "abc", `${token}.x`, `${payload}.`, "a".repeat(2000)]) assert.deepEqual(readLink(bad, SECRET, now), { problem: "invalid" });
});

/** A passkey on a phone, as WebAuthn would use it. */
function phone(type: "ec" | "ed25519" = "ec") {
  const pair = type === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
  const id = Buffer.from("credential-id-123456").toString("base64url");
  const key = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const approve = (challenge: Buffer, options: { host?: string; origin?: string; flags?: number; type?: string } = {}): Assertion => {
    const host = options.host ?? HOST;
    const clientDataJSON = Buffer.from(JSON.stringify({ type: options.type ?? "webauthn.get", challenge: challenge.toString("base64url"), origin: options.origin ?? `https://${host}` }));
    const authenticatorData = Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from([options.flags ?? 0x05]), Buffer.from([0, 0, 0, 7])]);
    const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    const signature = sign(type === "ec" ? "sha256" : null, signed, pair.privateKey);
    return { id, authenticatorData: authenticatorData.toString("base64url"), clientDataJSON: clientDataJSON.toString("base64url"), signature: signature.toString("base64url") };
  };
  return { passkey: { id, key }, setting: `${id}.${key}`, approve };
}

test("the owner's passkey approves the one request it signed for, on this site, with them verified", () => {
  const { passkey, approve } = phone();
  const challenge = challengeFor(SECRET, "link-token");
  const check = (assertion: Assertion, passkeys = [passkey]) => verifyAssertion(assertion, { passkeys, host: HOST, challenge });
  assert.equal(check(approve(challenge)), true);
  // Another request's challenge, another site, a page that isn't this site, or no Face ID: refused.
  assert.equal(check(approve(challengeFor(SECRET, "another-token"))), false);
  assert.equal(check(approve(challenge, { host: "evil.example.com" })), false);
  assert.equal(check(approve(challenge, { origin: "https://evil.example.com" })), false);
  assert.equal(check(approve(challenge, { flags: 0x01 })), false);
  assert.equal(check(approve(challenge, { type: "webauthn.create" })), false);
  // A key that isn't the owner's, however well formed, is refused.
  const stranger = phone();
  assert.equal(check(stranger.approve(challenge), [{ id: passkey.id, key: phone().passkey.key }]), false);
  const tampered = approve(challenge);
  assert.equal(check({ ...tampered, signature: phone().approve(challenge).signature }), false);
  assert.equal(check({ ...approve(challenge), id: "someone-else-1234567" }), false);
  const ed = phone("ed25519");
  assert.equal(verifyAssertion(ed.approve(challenge), { passkeys: [ed.passkey], host: HOST, challenge }), true);
});

test("setup needs a long secret, a passkey and the site's host, and reads only what's well formed", () => {
  const { setting } = phone();
  assert.equal(readPasskeys(`${setting}, nonsense, a.b`).length, 1);
  assert.equal(readPasskeys(`${setting},${phone().setting}`).length, 2);
  assert.equal(linkSetup({ APPROVAL_LINK_SECRET: SECRET, APPROVAL_PASSKEY: setting }), null);
  assert.equal(linkSetup({ APPROVAL_LINK_SECRET: "short", APPROVAL_PASSKEY: setting, VERCEL_PROJECT_PRODUCTION_URL: HOST }), null);
  assert.equal(linkSetup({ APPROVAL_LINK_SECRET: SECRET, VERCEL_PROJECT_PRODUCTION_URL: HOST }), null);
  assert.equal(linkSetup({ APPROVAL_LINK_SECRET: SECRET, APPROVAL_PASSKEY: setting, VERCEL_PROJECT_PRODUCTION_URL: HOST })?.host, HOST);
  assert.equal(linkSetup({ APPROVAL_LINK_SECRET: SECRET, APPROVAL_PASSKEY: setting, VERCEL_PROJECT_PRODUCTION_URL: HOST, APPROVAL_PASSKEY_HOST: "https://Board.Example.com/" })?.host, "board.example.com");
  // What's signed covers everything granted: plan, repository, project and level.
  const base = { plan: "Fix", repo: "o/r", project: "" };
  const fingerprints = [base, { ...base, plan: "Fix it" }, { ...base, repo: "o/other" }, { ...base, project: "web", level: "production" as const }, { ...base, level: "production" as const }].map(scopeHash);
  assert.equal(new Set(fingerprints).size, fingerprints.length);
  assert.equal(scopeHash(base), scopeHash({ ...base, level: "changes" }));
  assert.notEqual(reviewPurpose("m", base), reviewPurpose("m", { ...base, repo: "o/other" }));
  assert.equal(readAssertion({ id: "a", authenticatorData: "b", clientDataJSON: "c", signature: "d" })?.id, "a");
  assert.equal(readAssertion({ id: "a", authenticatorData: "b+/", clientDataJSON: "c", signature: "d" }), null);
});
