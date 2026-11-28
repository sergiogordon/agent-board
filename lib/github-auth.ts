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

/** What a job needs: the repositories (`owner/name`), and write access at a level, or reading only. */
export type Need = { repos?: string[]; write?: Level };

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

/** Whether the site has a GitHub App set up for minting. */
export function hasApp(env: Env): boolean {
  return Boolean(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_INSTALLATION_ID);
}

/**
 * A token for one job. Undefined when the site has no GitHub credential for agents. Throws if the App is set up and
 * GitHub refuses to mint: a job must never quietly fall back to something broader.
 */
export async function githubToken(need: Need, env: Env = process.env, fetcher: Fetch = fetch): Promise<string | undefined> {
  if (!hasApp(env)) return env.AGENT_GITHUB_TOKEN?.replace(/\s+/g, "") || undefined;
  const key = env.GITHUB_APP_PRIVATE_KEY!.replace(/\\n/g, "\n");
  const names = [...new Set((need.repos ?? env.AGENT_READ_REPOS?.split(",") ?? []).map((repo) => repo.trim().split("/").pop() ?? "").filter(Boolean))];
  const response = await fetcher(`https://api.github.com/app/installations/${encodeURIComponent(env.GITHUB_APP_INSTALLATION_ID!)}/access_tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${appJwt(env.GITHUB_APP_ID!, key)}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    body: JSON.stringify({ permissions: permissionsFor(need.write), ...(names.length ? { repositories: names } : {}) }),
  });
  if (!response.ok) throw new Error(`GitHub wouldn't mint a token (${response.status})`);
  const token = (await response.json()).token;
  if (typeof token !== "string" || !token) throw new Error("GitHub's answer had no token");
  return token;
}

/** The repository as GitHub knows it: its permanent id and current full name. Null if it can't be found. */
export async function canonicalRepo(repo: string, token: string, fetcher: Fetch = fetch): Promise<{ id: string; name: string } | null> {
  const response = await fetcher(`https://api.github.com/repos/${repo}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
  if (!response.ok) return null;
  const found = await response.json();
  return found?.id && typeof found.full_name === "string" ? { id: String(found.id), name: found.full_name } : null;
}

/** Signs `text` for a broker ticket. */
export const sign = (text: string, secret: string) => createHmac("sha256", secret).update(text).digest("base64url");
