/**
 * The planner-worker flow: Gemini reads the ask and the repository and writes a plan in the thread, then each step goes
 * to a worker by a tag, one step at a time: Claude for careful or multi-file work, Codex for well-scoped work. Codex
 * reviews last. Dependency-free. It only adds prompt text and picks who intake tags, and tags still start jobs the usual
 * way, so the one-job-per-agent queue, the job timeout and approval gating (APPROVAL NEEDED, decided only by the owner)
 * are untouched.
 */
import type { AgentKey } from "./agents.ts";
import { approvalLine } from "./approval.ts";
import { mentioned } from "./wake.ts";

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

type Seen = { id: string; text: string; re?: string; by?: { actor: string }; labels?: Record<string, string> };

/** Tells whether an actor is one of the board's agents. Passed in, so this file needn't import the runner. */
export type IsAgent = (actor: string) => boolean;

/** The marker of a handoff in a plan: "Step N" or, for review fixes, "Fix round N". */
const MARK = /\b(Step|Fix round) \d+\b/i;
const FIX = /\bFix round \d+\b/i;

/** The agents an answer tags with a full mention, the only kind the board dispatches. Plain handles start no one. */
export function recipients(text: string, isAgent: IsAgent): string[] {
  return mentioned(text).filter(isAgent);
}

/** Whether an answer hands the plan on: a qualified agent mention with "Step N" or "Fix round N". */
export function handsOff(text: string, isAgent: IsAgent): boolean {
  return MARK.test(text) && recipients(text, isAgent).length > 0;
}

/** Whether an answer hands the plan on in a way the board will run: a handoff that names exactly one agent. */
export function validHandoff(text: string, isAgent: IsAgent): boolean {
  return MARK.test(text) && recipients(text, isAgent).length === 1;
}

/** Whether an answer is a plan. */
export function isPlan(text: string): boolean {
  return text.includes(PLAN_HEADING);
}

function planAt(thread: Seen[]): number {
  for (let at = thread.length - 1; at >= 0; at -= 1) {
    const line = thread[at];
    if (line.labels?.[PLANNER] === "result" && isPlan(line.text)) return at;
  }
  return -1;
}

/** The thread's plan: Gemini's latest plan answer, and only when someone asked for a plan with the flag before it. */
export function activePlan(thread: Seen[]): number {
  const at = planAt(thread);
  return at > 0 && thread.slice(0, at).some((line) => flagged(line.text)) ? at : -1;
}

/**
 * The handoffs of the plan, oldest first. The plan's own reply counts: the planner tags step 1 in the same answer.
 */
function handoffs(thread: Seen[], isAgent: IsAgent): Seen[] {
  const plan = activePlan(thread);
  if (plan < 0) return [];
  return thread.slice(plan).filter((line) => line.by && isAgent(line.by.actor) && handsOff(line.text, isAgent));
}

/**
 * Whether the message marked as asked is a handoff of the plan: the plan's own reply (step 1) or a later agent answer
 * that tags the next owner. A person's later message, or an unrelated follow-up in the same thread, is its own ask.
 */
export function inPlan(thread: Seen[], asked: string, isAgent: IsAgent): boolean {
  return handoffs(thread, isAgent).some((line) => line.id === asked);
}

/**
 * Whether an approval request (an agent's answer asking, by its id) came from a job of the plan: the answer replies to
 * a handoff of the plan, or to the approval of an earlier plan step, and no handoff has been made since it asked.
 */
function requestInPlan(thread: Seen[], request: string, isAgent: IsAgent): boolean {
  const plan = activePlan(thread);
  const at = thread.findIndex((line) => line.id === request);
  const line = thread[at];
  if (plan < 0 || at < plan || !line?.by || !isAgent(line.by.actor) || !approvalLine(line.text) || !line.re) return false;
  if (thread.slice(at + 1).some((later) => later.by && isAgent(later.by.actor) && handsOff(later.text, isAgent))) return false;
  const source = thread.findIndex((each) => each.id === line.re);
  if (source < plan || source >= at) return false;
  if (inPlan(thread, line.re, isAgent)) return true;
  // The step was itself resumed by an approval: the board's note replies to the earlier request.
  const earlier = thread[source].re;
  return Boolean(earlier) && earlier !== request && requestInPlan(thread.slice(0, source), earlier as string, isAgent);
}

/**
 * Whether the job is the owner's approval of a step of the plan. `request` is the exact id of the approval request the
 * owner decided (carried on the job, not guessed from the thread): it must be an answer of a plan job.
 */
export function approvedStep(thread: Seen[], asked: string, isAgent: IsAgent, approved: boolean, request?: string): boolean {
  if (!approved || !request) return false;
  const at = thread.findIndex((line) => line.id === asked);
  const asking = thread.findIndex((line) => line.id === request);
  if (at < 0 || asking < 0 || at <= asking) return false;
  return requestInPlan(thread, request, isAgent);
}

/**
 * Whether the job is part of the plan run that the request's task covers: the planner's own job on the flagged root,
 * a handoff of the plan, or the approved continuation of one. Any other job in the thread is its own ask.
 */
export function partOfPlan(thread: Seen[], asked: string, isAgent: IsAgent, approved = false, request?: string): boolean {
  const root = thread[0];
  if (root && root.id === asked && flagged(root.text)) return true;
  return inPlan(thread, asked, isAgent) || approvedStep(thread, asked, isAgent, approved, request);
}

/** How many rounds of review fixes the thread has asked for since the plan. */
export function reviewRounds(thread: Seen[], isAgent: IsAgent): number {
  return handoffs(thread, isAgent).filter((line) => FIX.test(line.text)).length;
}

/** The most handoffs a plan may make in all, whatever they say: its steps, plus a fix and a re-review per round. */
export const MAX_HANDOFFS = MAX_STEPS + 2 * MAX_REVIEW_ROUNDS;

/** How many steps the active plan wrote (its numbered lines), at most MAX_STEPS. */
function stepsOf(thread: Seen[]): number {
  const plan = activePlan(thread);
  const counted = plan < 0 ? 0 : (thread[plan].text.match(/^\s*\d+\.\s/gm) ?? []).length;
  return counted > 0 ? Math.min(counted, MAX_STEPS) : MAX_STEPS;
}

/**
 * The most handoffs this plan may make, from what was recorded and not from what the handoffs say: one per step of the
 * plan, then a fix and a re-review for each of the allowed rounds. A fix handoff worded "Step N" still uses the budget.
 */
export function handoffLimit(thread: Seen[]): number {
  return stepsOf(thread) + 2 * MAX_REVIEW_ROUNDS;
}

/**
 * Why a planned handoff must not run (and whether that ends the request's task), or null when it may (or when it isn't part of a plan). Held in code, not only
 * in the prompt: a handoff must name one agent and it must be this one, one that isn't the newest is stale, and the review
 * and total handoff limits are counted here. `mine` tells whether an actor is the agent running this job.
 */
export function handoffProblem(thread: Seen[], asked: string, isAgent: IsAgent, mine: IsAgent = isAgent): { reason: string; final: boolean } | null {
  if (!inPlan(thread, asked, isAgent)) return null;
  const line = thread.find((each) => each.id === asked);
  const all = handoffs(thread, isAgent);
  const tagged = line ? recipients(line.text, isAgent) : [];
  if (tagged.length !== 1 || !mine(tagged[0])) return { reason: "This handoff doesn't name exactly one agent, me, so I'm not running it. The step needs one owner.", final: false };
  if (all[all.length - 1]?.id !== asked) return { reason: "A newer step of this plan has been handed on since, so I'm not running this old one.", final: false };
  if ((line && FIX.test(line.text) && reviewRounds(thread, isAgent) > MAX_REVIEW_ROUNDS) || all.length > Math.min(MAX_HANDOFFS, handoffLimit(thread))) {
    return { reason: `The plan has used its limit of handoffs (${MAX_REVIEW_ROUNDS} rounds of review fixes). I'm stopping here for the owner to decide what is left.`, final: true };
  }
  return null;
}

/** Whether the first message of a thread asked for a plan, so its task isn't finished by any one step of it. */
export function plannedRoot(root: { text: string } | undefined): boolean {
  return Boolean(root && flagged(root.text));
}

/**
 * Whether an answer moves a plan along: a plan or a step that hands on to exactly one agent, which the board will run.
 * A plan with no recipient, or two, starts no one, so it is the request's result, not progress.
 */
export function advances(note: string | null, answer: string | null, isAgent: IsAgent): boolean {
  return !note && Boolean(answer) && !approvalLine(answer ?? "") && validHandoff(answer ?? "", isAgent);
}

/**
 * Whether a job's answer ends the planned request: the planner handing on its plan, or a worker handing on a step
 * (or waiting for the owner's approval), does not. A failed or stopped job (a note) always does.
 */
export function concludes(note: string | null, answer: string | null, isAgent: IsAgent): boolean {
  if (note || !answer) return true;
  return !(validHandoff(answer, isAgent) || approvalLine(answer));
}

/** The prompt lines for the agent's part in a planned job, or "" when this job isn't part of one. `mention` writes each worker's full tag. */
export function planNote(input: { agent: AgentKey; thread: Seen[]; asked: string; on?: AgentKey[]; isAgent?: IsAgent; approved?: boolean; request?: string }, mention: Record<"claude" | "codex", string>): string {
  const asked = input.thread.find((line) => line.id === input.asked);
  if (input.agent === PLANNER && asked && flagged(asked.text)) {
    const workers = (["claude", "codex"] as const).filter((key) => !input.on || input.on.includes(key));
    if (workers.length === 0) return "";
    const owners = workers.map((key) => (key === "claude" ? `claude for work that needs care or spans several files` : `codex for well-scoped implementation`)).join(", and ");
    const reviewer = workers.includes("codex") ? "codex" : "claude";
    const tags = workers.map((key) => `${key} is ${mention[key]}`).join(", ");
    return `- You are the planner for this thread. Read the ask and the repository, and change nothing. Answer with a plan that starts with the line "${PLAN_HEADING}", then at most ${MAX_STEPS} numbered steps, each as "N. [owner] what to do and how to tell it is done". Write each owner as a bare name with no @ and no tag: ${owners}. The last step is "Final review" by ${reviewer}; if the same agent also did the work, that agent reviews its own change as the end of its last step, not as a step of its own. Two steps in a row for the same owner are one step. Then, as the last line of the same answer, tag only the owner of step 1, with "Step 1" next to the tag. Write the tag exactly as ${tags} (a plain handle starts no one). Tag no one else, and put no other tag in the plan.\n`;
  }
  if ((input.agent === "claude" || input.agent === "codex") && input.isAgent) {
    const handoff = inPlan(input.thread, input.asked, input.isAgent);
    const resumed = !handoff && approvedStep(input.thread, input.asked, input.isAgent, Boolean(input.approved), input.request);
    if (!handoff && !resumed) return "";
    const other = input.agent === "claude" ? mention.codex : mention.claude;
    const start = resumed
      ? `the message marked >>> is the owner's approval of the change your step asked for. Finish that step with the access it gives`
      : `the message marked >>> hands you a step of it. Do only that step (and any steps right after it that are also yours)`;
    return `- This thread has a plan (${PLAN_HEADING}), and ${start}; never tag yourself, and say plainly what you did and didn't verify. Then end your answer by tagging the owner of the next step, ${other} if it is theirs, with "Step N" next to the tag, written exactly as ${other} and no one else. If no step is left, tag no one. If your step needs approval, end with the approval request instead and tag no one: the plan goes on after the owner decides.
- For the final review, check the whole change against the ask and the plan. If it is sound, say so and tag no one. If not, list what to fix and tag only the agent that did the work, written as ${other} if that is the other agent, with "Fix round N" next to the tag, counting from 1; when that agent is done, it tags the reviewer again. The board refuses a handoff after ${MAX_REVIEW_ROUNDS} rounds of fixes, so after round ${MAX_REVIEW_ROUNDS} stop tagging and say what is left, for the owner to decide.\n`;
  }
  return "";
}
