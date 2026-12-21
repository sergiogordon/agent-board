import { mayAccess } from "./access";
import { reuseRound } from "./round";
import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { agentJob, type Job } from "@/workflows/agent";

/** Starts one agent's job for one message. The board may deliver a message twice; the job starts once. */
export async function startAgent(job: Job) {
  const secret = process.env.BROKER_SECRET?.trim();
  if (secret && job.thread !== job.id && mayAccess(job.agent, process.env)) {
    const { team } = await import("./board");
    const history = await team.thread(job.thread).catch(() => null);
    if (history && history.message.id === job.thread) {
      const grant = reuseRound([history.message, ...history.replies], job, secret);
      if (grant) job = { ...job, grant };
    }
  }
  try {
    await start(agentJob, [job], { experimental_hook: { token: `${job.agent}:job:${job.id}`, experimental_minRetention: "26h" } });
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
  }
}

/** Starts the one job an approval allows. False if that request was already approved. */
export async function startApproved(job: Job, request: string): Promise<boolean> {
  try {
    await start(agentJob, [job], { experimental_hook: { token: `${job.agent}:approval:${request}`, experimental_minRetention: "26h" } });
    return true;
  } catch (error) {
    if (HookConflictError.is(error)) return false;
    throw error;
  }
}
