import { AGENTS, type AgentKey, label, type Line, readEnv, stopRequested } from "./agents.ts";
import { hub } from "./board.ts";
import type { Ticket } from "./broker.ts";

/**
 * Whether the job a broker ticket was signed for is still running. The board is the record: a job's status line is
 * labelled "working" from its start, and `settle` deletes it or relabels it when the job ends. A stop request from the
 * owner after the job's message also ends it. So a finished, stopped or cancelled job's ticket stops working at once,
 * whatever time is left on it. Fails closed: if the board can't be read, the answer is no.
 */
export async function jobActive(ticket: Ticket, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const agent = AGENTS[ticket.agent as AgentKey];
    if (!agent) return false;
    const { message, replies } = await hub.as(agent.profile).thread(ticket.thread);
    const thread: Line[] = [message, ...replies].map((each) => ({ id: each.id, text: each.text, createdAt: each.createdAt, by: { actor: each.by.actor }, author: each.author, labels: each.labels }));
    const status = thread.find((line) => line.id === `${agent.key}-status-${ticket.job}`);
    if (status?.labels?.[label(agent)] !== "working") return false;
    return !stopRequested(thread, ticket.job, readEnv(env), env.BOARD_PROFILE ?? "serg");
  } catch {
    return false;
  }
}
