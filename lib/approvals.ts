import { mayAccess } from "@/lib/access";
import { AGENTS, type AgentKey, KEYS, label, readEnv } from "@/lib/agents";
import { approvalRequest, approvalState } from "@/lib/approval";
import { fail, team } from "@/lib/board";
import { authorizeDelegate } from "@/lib/delegated-approval";

/** Verify the distinct, scoped Chief of Staff identity on every delegated approval route. */
export function delegateFor(request: Request) {
  const result = authorizeDelegate(request.headers.get("authorization"), process.env);
  if ("delegate" in result) return result;
  return { refused: fail(new Error(result.status === 503 ? "Delegated approvals are not configured." : "Not allowed."), result.status) };
}

/** The agent whose own answer this is, if one of this site's sandbox agents posted it as a result. */
export function agentOf(message: { by: { actor: string }; labels?: Record<string, string> }, env = readEnv(process.env)): AgentKey | null {
  return KEYS.find((each) => message.by.actor === `vercel:project:${env.project}:${env.environment}+${AGENTS[each].profile}` && message.labels?.[label(AGENTS[each])] === "result") ?? null;
}

/** The agent behind an answer that may be approved here: on, and given access. Null otherwise. */
export function approvable(key: AgentKey | null, env = readEnv(process.env)): boolean {
  return Boolean(key) && env.on.includes(key as AgentKey) && mayAccess(key as string, process.env);
}

/** The id of a Vercel project given by name or id, as the agents' token sees it. */
export async function projectId(project: string): Promise<string | null> {
  const token = process.env.AGENT_VERCEL_TOKEN?.replace(/\s+/g, "");
  if (!token) return null;
  const response = await fetch(`https://api.vercel.com/v9/projects/${encodeURIComponent(project)}`, { headers: { authorization: `Bearer ${token}` } });
  return response.ok ? ((await response.json()).id ?? null) : null;
}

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
