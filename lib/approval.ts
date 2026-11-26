/**
 * What an agent asks for when it wants to change something, and what the owner may grant it. Dependency-free, so
 * the board, the server and the tests share it. A grant is only ever made by the owner on the site.
 */

/** `changes` can't reach production. `production` can. */
export type Level = "changes" | "production";

/** Write access for one job: to one GitHub repository, one Vercel project, or both. */
export type Grant = { level: Level; plan: string; repo?: string; project?: string };

export type ApprovalRequest = { plan: string; repo: string; project: string };

/** How long after an agent asks that its request can still be approved. */
export const APPROVAL_HOURS = 24;

/** The last `APPROVAL NEEDED:` line of an agent's answer, if it has one. */
export function approvalRequest(text: string): ApprovalRequest | null {
  const outsideCode = text.replace(/```[\s\S]*?```/g, "");
  const line = [...outsideCode.matchAll(/^[ \t>*_-]*APPROVAL NEEDED[*_]*:[*_]*[ \t]*(.+)$/gim)].pop()?.[1];
  if (!line) return null;
  const repo = /\brepo=`?([\w.-]+\/[\w.-]+)`?/.exec(line);
  const project = /\bproject=`?([\w.-]+)`?/.exec(line);
  const plan = line
    .replace(repo?.[0] ?? "", "")
    .replace(project?.[0] ?? "", "")
    .replace(/^[\s—–:,-]+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
  return plan ? { plan, repo: repo?.[1] ?? "", project: project?.[1] ?? "" } : null;
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9_.-]{1,100}$/;
const PROJECT = /^(?!\.)[A-Za-z0-9_.-]{1,100}$/;

/**
 * Checks what the owner chose. `own` is this site's repository and project: nothing may be granted on them, so an
 * agent can never rewrite the rules that hold it.
 */
export function checkGrant(input: { level: unknown; plan: string; repo: unknown; project: unknown; confirm: unknown }, own: { repo: string; project: string }): { grant: Grant } | { problem: string } {
  const level = input.level === "production" ? "production" : input.level === "changes" ? "changes" : null;
  if (!level) return { problem: "Choose changes or production." };
  const repo = typeof input.repo === "string" ? input.repo.trim() : "";
  const project = typeof input.project === "string" ? input.project.trim() : "";
  if (!repo && !project) return { problem: "Name a repository or a Vercel project." };
  if (repo && !REPO.test(repo)) return { problem: "Write the repository as owner/name." };
  if (project && !PROJECT.test(project)) return { problem: "That doesn't look like a Vercel project name." };
  if (project && level !== "production") return { problem: "Changing a Vercel project needs production approval." };
  if (level === "production" && input.confirm !== "prod") return { problem: 'Type "prod" to approve production access.' };
  const same = (a: string, b: string) => Boolean(b) && a.toLowerCase() === b.toLowerCase();
  if (repo && same(repo, own.repo)) return { problem: "Agents can't be given write access to this board's own code." };
  if (project && (same(project, own.project) || same(project, own.repo.split("/")[1] ?? ""))) return { problem: "Agents can't be given write access to this board's own project." };
  return { grant: { level, plan: input.plan, ...(repo ? { repo } : {}), ...(project ? { project } : {}) } };
}
