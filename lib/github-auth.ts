/**
 * GitHub credentials for agent jobs, minted and held on the site's side. A sandbox never holds one: the firewall adds
 * the token on the way out (see `accessRules`), the same way it adds the Vercel token. Dependency-free, so tests can
 * run it in plain Node.
 *
 * Preferred: a GitHub App installed on the repositories agents may reach (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`,
 * `GITHUB_APP_INSTALLATION_ID`). Each job gets an installation token that lasts an hour and is limited to the repositories
 * and permissions the job needs: read-only for a plain job, and write on the one approved repository for an approved
 * one. Without an App, `AGENT_GITHUB_TOKEN` is used as is. It is no more than a stopgap: it never expires and can't be
 * narrowed here, though it is still outside the sandbox and the firewall still decides what may be sent with it.
 */
import { createHmac, createSign } from "node:crypto";

export type Level = "changes" | "production";

/**
 * What a job needs: the repositories (`owner/name`), and write access at a level, or reading only. A write token is
 * always limited to repository ids (`repoIds`, GitHub's permanent ids), never to names, which can be renamed or reused.
 */
export type Need = { repos?: string[]; repoIds?: string[]; write?: Level };

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const READ = { metadata: "read", contents: "read", pull_requests: "read", issues: "read", actions: "read" };
const CHANGES = { metadata: "read", contents: "write", pull_requests: "write", issues: "write" };
const PRODUCTION = { ...CHANGES, actions: "write" };

/** The permissions an installation token is limited to, by what the job needs. */
export function permissionsFor(write?: Level): Record<string, string> {
  return write === "production" ? PRODUCTION : write === "changes" ? CHANGES : READ;
}

const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** The App's own short-lived JWT, which only asks for installation tokens. */
export function appJwt(appId: string, privateKey: string, now = Date.now()): string {
  const seconds = Math.floor(now / 1000);
  const head = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iat: seconds - 30, exp: seconds + 540, iss: appId }))}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(privateKey, "base64url")}`;
}

const APP_VARS = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_INSTALLATION_ID"] as const;

/** Whether the site has a GitHub App set up for minting. Half a setup isn't one: see `githubToken`. */
export function hasApp(env: Env): boolean {
  return APP_VARS.every((name) => Boolean(env[name]?.trim()));
}

/** Throws when only some of the App's settings exist, so a typo or a missing variable can't quietly drop to a broader token. */
export function checkApp(env: Env): void {
  const missing = APP_VARS.filter((name) => !env[name]?.trim());
  if (missing.length > 0 && missing.length < APP_VARS.length) throw new Error(`The GitHub App is only partly set up: ${missing.join(", ")} missing`);
}

const READ_REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;

/**
 * The repositories (`owner/name`) a read token is limited to, from the job or from `AGENT_READ_REPOS`. Undefined means
 * the whole installation, which is what it is installed for, and only when the setting doesn't exist at all. Set but
 * blank means no repositories. Set but malformed throws: it never widens by being wrong.
 */
export function readEntries(repos: string[] | undefined, env: Env): string[] | undefined {
  if (repos === undefined && env.AGENT_READ_REPOS === undefined) return undefined;
  if (repos === undefined && env.AGENT_READ_REPOS!.trim() === "") return [];
  const listed = repos ?? env.AGENT_READ_REPOS!.split(",").map((each) => each.trim());
  if (listed.length === 0 || listed.some((each) => !READ_REPO.test(each))) throw new Error("The list of repositories agents may read is malformed; each must be owner/name");
  return [...new Set(listed.map((each) => each.toLowerCase()))];
}

type Mint = { permissions: Record<string, string>; repository_ids?: number[] };

async function mint(env: Env, fetcher: Fetch, body: Mint): Promise<string> {
  const key = env.GITHUB_APP_PRIVATE_KEY!.replace(/\\n/g, "\n");
  const response = await fetcher(`https://api.github.com/app/installations/${encodeURIComponent(env.GITHUB_APP_INSTALLATION_ID!.trim())}/access_tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${appJwt(env.GITHUB_APP_ID!.trim(), key)}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`GitHub wouldn't mint a token (${response.status})`);
  const token = (await response.json()).token;
  if (typeof token !== "string" || !token) throw new Error("GitHub's answer had no token");
  return token;
}

/**
 * Each entry's permanent repository id, owner included, so a read token is limited to those repositories and a
 * same-named repository under another owner never matches. The lookup uses a metadata-only token that stays here.
 * Throws if an entry can't be found, or now lives under another name (renamed or moved).
 */
async function readIds(entries: string[], env: Env, fetcher: Fetch): Promise<number[]> {
  const lookup = await mint(env, fetcher, { permissions: { metadata: "read" } });
  const ids: number[] = [];
  for (const entry of entries) {
    const found = await canonicalRepo(entry, lookup, fetcher);
    if (!found || found.name.toLowerCase() !== entry) throw new Error(`The repository ${entry} agents may read can't be verified (not found, renamed or moved)`);
    ids.push(Number(found.id));
  }
  return [...new Set(ids)];
}

/**
 * A token for one job. Undefined when the site has no GitHub credential for agents, or the read list is set but blank.
 * Throws if the App is partly set up, or set up and GitHub refuses to mint: a job must never quietly fall back to
 * something broader. The stopgap `AGENT_GITHUB_TOKEN` is used only when no App setting exists at all, and only for
 * reading: it can't be narrowed, so it is never used for a write, nor for a read once a read list is configured. A write needs `repoIds`.
 */
export async function githubToken(need: Need, env: Env = process.env, fetcher: Fetch = fetch): Promise<string | undefined> {
  checkApp(env);
  if (!hasApp(env)) {
    if (need.write) return undefined;
    // The stopgap token can't be narrowed, so a configured read list (even a blank one, or one from the job) can't be enforced: no token.
    if (need.repos !== undefined || env.AGENT_READ_REPOS !== undefined) return undefined;
    return env.AGENT_GITHUB_TOKEN?.replace(/\s+/g, "") || undefined;
  }
  if (need.write && !(need.repoIds?.length && need.repoIds.every((id) => /^[1-9][0-9]*$/.test(id)))) throw new Error("A write token needs the approved repository's id");
  if (need.write) return mint(env, fetcher, { permissions: permissionsFor(need.write), repository_ids: need.repoIds!.map(Number) });
  const entries = readEntries(need.repos, env);
  if (entries && entries.length === 0) return undefined;
  return mint(env, fetcher, { permissions: permissionsFor(undefined), ...(entries ? { repository_ids: await readIds(entries, env, fetcher) } : {}) });
}

/** The repository as GitHub knows it: its permanent id and current full name. Null if it can't be found. */
export async function canonicalRepo(repo: string, token: string, fetcher: Fetch = fetch): Promise<{ id: string; name: string; main?: string } | null> {
  const response = await fetcher(`https://api.github.com/repos/${repo}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
  if (!response.ok) return null;
  const found = await response.json();
  return found?.id && typeof found.full_name === "string" ? { id: String(found.id), name: found.full_name, ...(typeof found.default_branch === "string" ? { main: found.default_branch } : {}) } : null;
}

/** Signs `text` for a broker ticket. */
export const sign = (text: string, secret: string) => createHmac("sha256", secret).update(text).digest("base64url");
