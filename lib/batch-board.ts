import { AGENTS, type AgentKey, readEnv } from "@/lib/agents";
import { approvalRequest } from "@/lib/approval";
import { agentOf, approvable, boardStore, ownerName, ownTargets } from "@/lib/approvals";
import type { Candidate, Item } from "@/lib/batch";
import { team } from "@/lib/board";
import { decide } from "@/lib/decision";

type Context = { root: { id: string; channel: string }; key: AgentKey };

/** The request a ticked item names, loaded from its thread: only an answer one of this site's own agents posted counts. */
export async function loadCandidate(item: Item): Promise<Candidate<Context> | null> {
  const env = readEnv(process.env);
  const { message, replies } = await team.thread(item.thread);
  const asked = [message, ...replies].find((each) => each.id === item.id);
  const key = asked && agentOf(asked, env);
  const request = asked && approvalRequest(asked.text);
  if (!asked || !key || !request) return null;
  return { asked, request, agent: AGENTS[key].name, approvable: approvable(key, env), deleted: Boolean(asked.deleted), context: { root: message, key } };
}

/** Approves one prepared request exactly as the one-tap link does: `decide`, with the board as its store. */
export async function approveOne(item: Item, candidate: Candidate<Context>) {
  const own = ownTargets(readEnv(process.env));
  if (!own) return { status: 500, body: { error: "The site can't tell which repository is its own, so it won't grant write access." } };
  const { root, key } = candidate.context;
  const who = { by: ownerName(), via: "batch approvals page, with passkey" };
  return decide(candidate.asked, "approve", { confirm: item.prod ? "prod" : undefined, who, own, agent: candidate.agent }, boardStore(candidate.asked, root, key));
}
