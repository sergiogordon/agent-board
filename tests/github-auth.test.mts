import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { test } from "node:test";
import { appJwt, canonicalRepo, githubToken, permissionsFor } from "../lib/github-auth.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const app = { GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: pem.replace(/\n/g, "\\n"), GITHUB_APP_INSTALLATION_ID: "9" };

function mint() {
  const seen: { url: string; auth: string; body: { permissions: Record<string, string>; repositories?: string[]; repository_ids?: number[] } }[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    seen.push({ url, auth: String((init?.headers as Record<string, string>).authorization), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ token: "ghs_minted" }), { status: 201 });
  };
  return { seen, fetcher };
}

test("the App's JWT is signed with its key and names the App", () => {
  const [head, body, sig] = appJwt("123", pem, 1_700_000_000_000).split(".");
  assert.equal(JSON.parse(Buffer.from(head, "base64url").toString()).alg, "RS256");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  assert.equal(claims.iss, "123");
  assert.ok(claims.exp - claims.iat <= 600, "short-lived");
  assert.ok(createVerify("RSA-SHA256").update(`${head}.${body}`).verify(publicKey, sig, "base64url"));
});

test("a plain job gets a read-only token, an approved one write on its one repository", async () => {
  const read = mint();
  assert.equal(await githubToken({}, app, read.fetcher), "ghs_minted");
  assert.match(read.seen[0].url, /\/app\/installations\/9\/access_tokens$/);
  assert.match(read.seen[0].auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.ok(Object.values(read.seen[0].body.permissions).every((level) => level === "read"), "read only");

  const changes = mint();
  await githubToken({ repos: ["o/r"], repoIds: ["77"], write: "changes" }, app, changes.fetcher);
  assert.deepEqual(changes.seen[0].body.repository_ids, [77], "limited to the approved id, not a name");
  assert.equal(changes.seen[0].body.repositories, undefined);
  assert.equal(changes.seen[0].body.permissions.contents, "write");
  assert.equal(changes.seen[0].body.permissions.actions, undefined, "no workflow control below production");
  assert.equal(permissionsFor("production").actions, "write");
  for (const level of [undefined, "changes", "production"] as const) {
    const keys = Object.keys(permissionsFor(level));
    for (const never of ["administration", "workflows", "secrets", "environments", "members"]) assert.ok(!keys.includes(never), never);
  }

  // Which repositories a plain read job may see can be narrowed by the site.
  const some = mint();
  await githubToken({}, { ...app, AGENT_READ_REPOS: "o/a, o/b" }, some.fetcher);
  assert.deepEqual(some.seen[0].body.repositories, ["a", "b"]);
});

test("when GitHub won't mint, there is no quiet fallback to something broader", async () => {
  const refuse = async () => new Response("{}", { status: 403 });
  await assert.rejects(githubToken({}, { ...app, AGENT_GITHUB_TOKEN: "ghp_broad" }, refuse), /wouldn't mint/);
});

test("without an App, a token the site holds is used to read, never to write; without either, none", async () => {
  assert.equal(await githubToken({}, { AGENT_GITHUB_TOKEN: " ghp_a\n b " }), "ghp_ab");
  assert.equal(await githubToken({}, {}), undefined);
  assert.equal(await githubToken({ repos: ["o/r"], repoIds: ["7"], write: "changes" }, { AGENT_GITHUB_TOKEN: "ghp_broad" }), undefined, "the broad token can't be narrowed, so it never writes");
});

test("half an App setup is refused, with the stopgap token never taking over", async () => {
  const fetcher = mint().fetcher;
  for (const missing of ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_INSTALLATION_ID"]) {
    const partial = { ...app, AGENT_GITHUB_TOKEN: "ghp_broad", [missing]: undefined };
    await assert.rejects(githubToken({}, partial, fetcher), new RegExp(`partly set up: ${missing}`));
    await assert.rejects(githubToken({ repos: ["o/r"], repoIds: ["7"], write: "changes" }, { ...partial, [missing]: "  " }, fetcher), /partly set up/);
  }
});

test("a write token needs the approved repository's id", async () => {
  const sent = mint();
  for (const need of [{ write: "changes" as const }, { repos: ["o/r"], write: "changes" as const }, { repos: ["o/r"], repoIds: ["r"], write: "production" as const }, { repoIds: [], write: "changes" as const }]) {
    await assert.rejects(githubToken(need, app, sent.fetcher), /repository's id/);
  }
  assert.equal(sent.seen.length, 0, "nothing was minted");
});

test("the read allowlist fails closed: malformed or empty never means the whole installation", async () => {
  for (const bad of [",", "a", "o/r, bad name", "o/", "/r", "o/r,,"]) {
    await assert.rejects(githubToken({}, { ...app, AGENT_READ_REPOS: bad }, mint().fetcher), /malformed/, bad);
  }
  const unset = mint();
  await githubToken({}, { ...app, AGENT_READ_REPOS: "  " }, unset.fetcher);
  assert.equal(unset.seen[0].body.repositories, undefined, "unset or blank means the installation, as installed");
  await assert.rejects(githubToken({ repos: [] }, app, mint().fetcher), /malformed/);
});

test("a repository is known by its permanent id and current name", async () => {
  const found = async () => new Response(JSON.stringify({ id: 42, full_name: "Acme/App" }), { status: 200 });
  assert.deepEqual(await canonicalRepo("acme/old-name", "t", found), { id: "42", name: "Acme/App" });
  assert.equal(await canonicalRepo("acme/none", "t", async () => new Response("{}", { status: 404 })), null);
});
