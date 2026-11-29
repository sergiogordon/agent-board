/**
 * The planner-worker flow: Gemini reads the ask and the repository and writes a plan in the thread, then each step goes
 * to a worker by a tag, one step at a time: Claude for careful or multi-file work, Codex for well-scoped work. Codex
 * reviews last. Dependency-free. It only adds prompt text and picks who intake tags, and tags still start jobs the usual
 * way, so the one-job-per-agent queue, the job timeout and approval gating (APPROVAL NEEDED, decided only by the owner)
 * are untouched.
 */
import type { AgentKey } from "./agents.ts";

/** Written in the message that tags Gemini to say: plan first. */
export const PLAN_FLAG = "#plan";

/** The heading of a plan. Workers know a thread is planned when Gemini's answer has it. */
export const PLAN_HEADING = "## Plan";

/** The most steps a plan may have, review included. */
export const MAX_STEPS = 8;

/** How many rounds of fixes review may ask for before the owner is asked instead. */
export const MAX_REVIEW_ROUNDS = 3;

export const PLANNER: AgentKey = "gemini";

/** Whether text carries the plan flag (`#plan`, as a word of its own). */
export function flagged(text: string): boolean {
  return /(^|\s)#plan\b/i.test(text);
}

/**
 * Whether an intake job is planned first: its own `plan` wins, else the `PLANNER_DEFAULT` setting (`on`).
 * Needs Gemini to be switched on; otherwise the job goes to its own agent unplanned, not to one that isn't running.
 */
export function planFirst(plan: boolean | undefined, setting: string | undefined, on: AgentKey[]): boolean {
  if (!on.includes(PLANNER)) return false;
  return plan ?? (setting ?? "").trim().toLowerCase() === "on";
}

type Seen = { id: string; text: string; labels?: Record<string, string> };

/** Whether Gemini has already written a plan in this thread. */
export function hasPlan(thread: Seen[]): boolean {
  return thread.some((line) => line.labels?.[PLANNER] === "result" && line.text.includes(PLAN_HEADING));
}

/** The prompt lines for the agent's part in a planned job, or "" when this job isn't part of one. */
export function planNote(input: { agent: AgentKey; thread: Seen[]; asked: string }, handles: Record<"claude" | "codex", string>): string {
  const asked = input.thread.find((line) => line.id === input.asked);
  if (input.agent === PLANNER && asked && flagged(asked.text)) {
    return `- You are the planner for this thread. Read the ask and the repository, and change nothing. Answer with a plan that starts with the line "${PLAN_HEADING}", then at most ${MAX_STEPS} numbered steps, each as "N. [owner] what to do and how to tell it is done". Owner is ${handles.claude} for work that needs care or spans several files, and ${handles.codex} for well-scoped implementation. The last step is always "Final review" by ${handles.codex}. Then tag only the owner of step 1, with "Step 1" next to the tag. Tag no one else.\n`;
  }
  if ((input.agent === "claude" || input.agent === "codex") && hasPlan(input.thread)) {
    return `- This thread has a plan (${PLAN_HEADING}). If the message marked >>> names one of its steps, do only that step and say plainly what you did and didn't verify. Then end your answer by tagging the owner of the next step, with "Step N" next to the tag, and no one else. If your step needs approval, end with the approval request instead and tag no one: the plan goes on after the owner decides.
- For the final review, check the whole change against the ask and the plan. If it is sound, say so and tag no one. If not, list what to fix and tag the agent that did the work; when that agent is done, it tags the reviewer again. After ${MAX_REVIEW_ROUNDS} rounds of fixes, stop tagging and say what is left, for the owner to decide.\n`;
  }
  return "";
}
