import { start } from "workflow/api";
import { HookConflictError } from "workflow/errors";
import { codexJob, type Job } from "@/workflows/codex";

/** Starts the job for one message. The board may deliver a message twice; the job starts once. */
export async function startCodex(job: Job) {
  try {
    await start(codexJob, [job], { experimental_hook: { token: `codex:job:${job.id}`, experimental_minRetention: "26h" } });
  } catch (error) {
    if (!HookConflictError.is(error)) throw error;
  }
}
