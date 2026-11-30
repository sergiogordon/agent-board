import { mayAccess } from "@/lib/access";
import { AGENTS, type AgentKey, KEYS, label, readEnv } from "@/lib/agents";
import { APPROVAL_HOURS, approvalRequest, approvalState, type Lookup } from "@/lib/approval";
import { readWindow } from "@/lib/batch";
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

/**
 * Every request waiting for a decision across all channels, however many channels, threads or messages there are in the
 * approval window, plus what couldn't be read (`incomplete`), so the dashboard never silently shows a short list.
 */
export async function pendingAll() {
  const env = readEnv(process.env);
  const { messages, incomplete } = await readWindow(
    {
      channels: (after) => team.channels({ limit: 200, ...(after ? { after } : {}) }),
      threads: (query) => team.threads({ ...query, limit: 100 }),
      thread: (id) => team.thread(id),
    },
    APPROVAL_HOURS,
  );
  const found = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    const request = approvalRequest(message.text);
    if (message.deleted || !request || !message.re) continue;
    const agent = agentOf(message, env);
    if (!agent || !approvable(agent, env) || approvalState(message) !== "pending") continue;
    found.push({ message, request, agent });
  }
  return { found: found.sort((a, b) => Date.parse(b.message.createdAt) - Date.parse(a.message.createdAt)), incomplete };
}

/** The thread a request was asked in, and the request itself, by the answer's id. */
export async function loadAsked(id: string, thread: string | undefined) {
  const { message, replies } = await team.thread(thread ?? id);
  const asked = [message, ...replies].find((each) => each.id === id);
  return { message, asked };
}

/** What a decision does here: notes in the thread, the label, and starting the approved job. */
export function boardStore(asked: { id: string }, root: { id: string; channel: string }, agent: AgentKey): Store {
  return {
    // No tags in these notes: the approved job is started here, not by the board's watcher.
    note: async (noteId, text) => (await team.reply(asked.id, { id: noteId, text })).id,
    label: async (state) => void (await team.label(asked.id, { set: { approval: state } })),
    start: async (grant, noteId) => {
      // Loaded here because the job itself uses the board.
      const { startApproved } = await import("@/lib/agent-start");
      return startApproved({ agent, id: noteId, thread: root.id, channel: root.channel, grant }, asked.id);
    },
    lookup,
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
