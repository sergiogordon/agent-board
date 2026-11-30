import { mayAccess } from "@/lib/access";
import { AGENTS, type AgentKey, isPerson, KEYS, label, readEnv } from "@/lib/agents";
import { approvalRequest, approvalState, type Lookup } from "@/lib/approval";
import { autoApprove } from "@/lib/standing";
import { canonicalRepo, githubToken } from "@/lib/github-auth";
import { type Assertion, challengeFor, linkSetup, linkUrl, signLink, verifyAssertion } from "@/lib/approval-link";
import { fail, team } from "@/lib/board";
import type { Store } from "@/lib/decision";
import { checkToken, intakeProfile } from "@/lib/intake";

/**
 * Lets in only a caller with the intake token, the same one `POST /api/intake` takes. Null when allowed; otherwise the
 * refusal. Agents never hold this token: it isn't passed into any sandbox (see lib/agent-job.ts).
 */
export function refuse(request: Request): Response | null {
  const token = (process.env.INTAKE_TOKEN ?? "").trim();
  if (!token || !intakeProfile(process.env.INTAKE_PROFILE, process.env.BOARD_PROFILE ?? "serg")) return fail(new Error("Intake isn't set up here."), 503);
  if (!checkToken(request.headers.get("authorization"), token)) return fail(new Error("Not allowed."), 401);
  return null;
}

/** The agent whose own answer this is, if one of this site's sandbox agents posted it as a result. */
export function agentOf(message: { by: { actor: string }; labels?: Record<string, string> }, env = readEnv(process.env)): AgentKey | null {
  return KEYS.find((each) => message.by.actor === `vercel:project:${env.project}:${env.environment}+${AGENTS[each].profile}` && message.labels?.[label(AGENTS[each])] === "result") ?? null;
}

/** The agent behind an answer that may be approved here: on, and given access. Null otherwise. */
export function approvable(key: AgentKey | null, env = readEnv(process.env)): boolean {
  return Boolean(key) && env.on.includes(key as AgentKey) && mayAccess(key as string, process.env);
}

/** A Vercel project given by name or id, as the agents' token sees it: its id, and the team that owns it. */
export async function projectInfo(project: string): Promise<{ id: string; teamId: string } | null> {
  const token = process.env.AGENT_VERCEL_TOKEN?.replace(/\s+/g, "");
  if (!token) return null;
  const response = await fetch(`https://api.vercel.com/v9/projects/${encodeURIComponent(project)}`, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) return null;
  const found = await response.json();
  return found.id && found.accountId ? { id: String(found.id), teamId: String(found.accountId) } : null;
}

/** The repository and project lookups a grant is bound with. Read-only GitHub access for the repository. */
export const lookup: Lookup = {
  repo: async (name) => {
    const token = await githubToken({ repos: [name] }).catch(() => undefined);
    return token ? canonicalRepo(name, token) : null;
  },
  project: projectInfo,
};

/** Requests waiting for a decision: an agent's answer asking, not decided, under a day old. Newest first. */
export async function pending(channel?: string) {
  const env = readEnv(process.env);
  const names = channel ? [channel] : (await team.channels({ limit: 200 })).channels.map((each) => each.path);
  const pages = await Promise.all(names.map((name) => team.channel(name).messages({ limit: 100 }).catch(() => ({ messages: [] }))));
  const found = [];
  for (const message of pages.flatMap((page) => page.messages)) {
    const request = approvalRequest(message.text);
    if (message.deleted || !request || !message.re) continue;
    const agent = agentOf(message, env);
    if (!agent || !approvable(agent, env) || approvalState(message) !== "pending") continue;
    found.push({ message, request, agent });
  }
  return found.sort((a, b) => Date.parse(b.message.createdAt) - Date.parse(a.message.createdAt));
}

/** The thread a request was asked in, and the request itself, by the answer's id. */
export async function loadAsked(id: string, thread: string | undefined) {
  const { message, replies } = await team.thread(thread ?? id);
  const asked = [message, ...replies].find((each) => each.id === id);
  return { message, asked };
}

/** What a decision does here: notes in the thread, the label, and starting the approved job. */
export function boardStore(asked: { id: string; text?: string }, root: { id: string; channel: string }, agent: AgentKey): Store {
  return {
    // No tags in these notes: the approved job is started here, not by the board's watcher.
    note: async (noteId, text, labels) => (await team.reply(asked.id, { id: noteId, text, ...(labels ? { labels } : {}) })).id,
    label: async (state) => void (await team.label(asked.id, { set: { approval: state } })),
    start: async (grant, noteId) => {
      // Loaded here because the job itself uses the board.
      const { startApproved } = await import("@/lib/agent-start");
      return startApproved({ agent, id: noteId, thread: root.id, channel: root.channel, grant }, asked.id);
    },
    lookup,
    read: (path) => readGithub(approvalRequest(asked.text ?? "")?.repo ?? "", path),
  };
}

/** This site's own repository and project, which nothing may be granted on. Null if the site can't tell. */
export function ownTargets(env = readEnv(process.env)): { repo: string; project: string; repoId?: string } | null {
  const owner = process.env.VERCEL_GIT_REPO_OWNER;
  const slug = process.env.VERCEL_GIT_REPO_SLUG;
  return owner && slug ? { repo: `${owner}/${slug}`, project: env.project, repoId: process.env.VERCEL_GIT_REPO_ID } : null;
}

/** The owner's name as the thread records it. */
export function ownerName(): string {
  const profile = process.env.BOARD_PROFILE ?? "serg";
  return profile.charAt(0).toUpperCase() + profile.slice(1);
}

/** A one-tap link for the owner to approve this request with their passkey, or null when links aren't set up. */
export function approvalLink(request: { id: string; thread: string; plan: string; repo: string; project: string; expiresAt: string }): string | null {
  const setup = linkSetup(process.env);
  return setup ? linkUrl(`https://${setup.host}`, signLink(request, setup.secret)) : null;
}

/**
 * Whether approving here needs the owner's passkey: yes once `APPROVAL_PASSKEY` is set. Then the Review button can't be
 * used by anything that only reaches the site, such as a caller with the protection bypass secret.
 */
export function passkeyRequired(): boolean {
  return Boolean(process.env.APPROVAL_PASSKEY?.trim());
}

/** Checks the owner's passkey signed `purpose`. Null when it did; otherwise why not. */
export function checkPasskey(assertion: Assertion | null, purpose: string): string | null {
  const setup = linkSetup(process.env);
  if (!setup) return "Approvals need your passkey, but it isn't fully set up here: set APPROVAL_LINK_SECRET and APPROVAL_PASSKEY.";
  if (!assertion) return "Approve with your passkey.";
  return verifyAssertion(assertion, { passkeys: setup.passkeys, host: setup.host, challenge: challengeFor(setup.secret, purpose) }) ? null : "Your passkey didn't check out. Try again.";
}

/** What the browser needs to ask for the passkey on `purpose`. Null when links aren't set up. */
export function passkeyRequest(purpose: string): { challenge: string; host: string; credentials: string[] } | null {
  const setup = linkSetup(process.env);
  return setup ? { challenge: challengeFor(setup.secret, purpose).toString("base64url"), host: setup.host, credentials: setup.passkeys.map((each) => each.id) } : null;
}

/** A read-only GitHub call as the agents' read token sees it, for judging whether a branch is still open. */
export async function readGithub(repo: string, path: string): Promise<{ status: number; json: any } | null> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!repo) return null;
  const token = await githubToken({ repos: [repo] }).catch(() => undefined);
  if (!token) return null;
  const response = await fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
  return { status: response.status, json: await response.json().catch(() => null) };
}

/**
 * Called for each message the board posts. If it is a sandbox agent's answer asking for approval and the owner's earlier
 * passkey approval of that same branch still stands (see lib/standing.ts), starts the follow-up job at once, with a grant
 * held to fast-forwarding that branch. Anything else, such as main, a new branch, a force push or a Vercel change, is left
 * waiting for the owner exactly as before. Never throws: a failure just leaves the request waiting.
 */
export async function coverStanding(messageId: string, thread: string | undefined): Promise<string> {
  try {
    const env = readEnv(process.env);
    const { message, replies } = await team.thread(thread ?? messageId);
    const asked = [message, ...replies].find((each) => each.id === messageId);
    const key = asked && agentOf(asked, env);
    if (!asked || !key || !approvalRequest(asked.text) || !approvable(key, env) || approvalState(asked) !== "pending") return "not a pending request";
    const request = approvalRequest(asked.text)!;
    const profile = process.env.BOARD_PROFILE ?? "serg";
    const outcome = await autoApprove(
      asked,
      AGENTS[key].name,
      {
        thread: [message, ...replies],
        trusted: (actor) => isPerson(actor, env, profile),
        lookup,
        read: (path) => readGithub(request.repo, path),
        now: Date.now(),
      },
      boardStore(asked, message, key),
    );
    return typeof outcome === "string" ? outcome : outcome.reason;
  } catch {
    return "failed";
  }
}
