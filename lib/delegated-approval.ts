import { type ApprovalRequest } from "./approval.ts";
import { checkToken, MIN_TOKEN } from "./intake.ts";

type Env = Record<string, string | undefined>;
type Delegate = { repos: ReadonlySet<string>; who: { by: string; via: string } };

const REPOSITORY = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.\.?$)[a-z0-9_.-]{1,100}$/;

/** The routine delegate is an opt-in principal, not an alias for the person or the intake bot. */
export function authorizeDelegate(header: string | null, env: Env):
  { delegate: Delegate } | { status: 401 | 503 } {
  const token = (env.CHIEF_OF_STAFF_APPROVAL_TOKEN ?? "").trim();
  const repos = (env.CHIEF_OF_STAFF_APPROVAL_REPOS ?? "").split(",").map((repo) => repo.trim().toLowerCase());
  if (token.length < MIN_TOKEN || /\s/.test(token) || token === env.INTAKE_TOKEN?.trim() || !repos.every((repo) => REPOSITORY.test(repo))) {
    return { status: 503 };
  }
  if (!checkToken(header, token)) return { status: 401 };
  return { delegate: { repos: new Set(repos), who: { by: "Chief of Staff (delegate)", via: "Grok chat" } } };
}

/** No Vercel project or higher privilege can be granted or declined through the routine delegate. */
export function inDelegateScope(delegate: Delegate, request: ApprovalRequest, boardRepo: string): boolean {
  const repo = request.repo.toLowerCase();
  return Boolean(boardRepo) && !request.project && repo !== boardRepo.toLowerCase() && delegate.repos.has(repo);
}

export function boardRepo(env: Env): string {
  return env.VERCEL_GIT_REPO_OWNER && env.VERCEL_GIT_REPO_SLUG ? `${env.VERCEL_GIT_REPO_OWNER}/${env.VERCEL_GIT_REPO_SLUG}` : "";
}
