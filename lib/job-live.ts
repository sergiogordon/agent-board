import { AGENTS, type AgentKey, label, type Line, readEnv, stopRequested } from "./agents.ts";
import { stillOpen } from "./round.ts";
import type { Ticket } from "./broker.ts";

/** Where the facts come from: the job's thread on the board, and the state of the workflow run that owns the job. */
export type Probe = { thread(ticket: Ticket): Promise<Line[]>; run(id: string): Promise<string> };

/** The real sources. Loaded on use, so the judgement below runs in plain Node. */
const live: Probe = {
  async thread(ticket) {
    const { hub } = await import("./board.ts");
    const agent = AGENTS[ticket.agent as AgentKey];
    const { message, replies } = await hub.as(agent.profile).thread(ticket.thread);
    return [message, ...replies].map((each) => ({ id: each.id, text: each.text, createdAt: each.createdAt, by: { actor: each.by.actor }, author: each.author, labels: each.labels }));
  },
  async run(id) {
    const { getRun } = await import("workflow/api");
    return getRun(id).status;
  },
};

/**
 * Whether the job a broker ticket was signed for is still running. Three things must all hold: the workflow run that
 * owns the job is running (so an external cancel ends it even though nothing settled the board); the job's status
 * line, found by the board's own id for it (`ticket.status`, which is not the key it was posted under), is still
 * labelled "working"; and the owner hasn't asked it to stop since the message that began it. Fails closed: if anything
 * can't be read, the answer is no.
 */
export async function jobActive(ticket: Ticket, env: NodeJS.ProcessEnv = process.env, probe: Probe = live): Promise<boolean> {
  try {
    const agent = AGENTS[ticket.agent as AgentKey];
    if (!agent) return false;
    if ((await probe.run(ticket.run)) !== "running") return false;
    const thread = await probe.thread(ticket);
    if (ticket.round && !stillOpen(thread, ticket.round)) return false;
    const status = thread.find((line) => line.id === ticket.status);
    if (status?.labels?.[label(agent)] !== "working") return false;
    return !stopRequested(thread, ticket.job, readEnv(env), env.BOARD_PROFILE ?? "serg");
  } catch {
    return false;
  }
}
