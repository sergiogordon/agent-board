import { createHash } from "node:crypto";
import { AGENTS, KEYS, isAgent, stopRequested, type AgentKey, type Env, type Line } from "./agents.ts";
import { approvalLine } from "./approval.ts";
import { fromIntake, untag } from "./intake.ts";

export const HARD_LIMIT = 10;
type Message = { id: string; text: string; labels: Record<string, string> };
export type Progress = { followUp: AgentKey[]; reason?: string };
type Plan = Progress & { job?: Message };
type Input = {
  thread: Line[]; agent: AgentKey; asked: string; answer: string; result: string;
  expectedOrigin?: string; env: Env; profile: string | null; siteProfile?: string; max?: string;
};

function prose(answer: string) {
  const lines: string[] = [];
  let fence = "";
  for (const raw of answer.split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence)) fence = "";
      continue;
    }
    fence = /^(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (!line || fence || line.startsWith(">")) continue;
    lines.push(line.replace(/^[\s#*_\-•]+/, "").replace(/\*\*/g, "").trim());
  }
  return lines;
}

function verdict(answer: string) {
  return /^(?:verdict\s*[:—-]\s*)?(BLOCK|PASS)\b/i.exec(prose(answer)[0] ?? "")?.[1].toUpperCase();
}

function decision(answer: string) {
  if (approvalLine(answer) || /^APPROVAL NEEDED\b/im.test(prose(answer).join("\n"))) return "Approval needed. The owner must decide the request before work continues.";
  if (prose(answer).some(line => /\bNEEDS (?:HUMAN|DECISION)\b/i.test(line.replace(/`[^`]*`/g, "")))) return "The agent needs a human decision on scope or risk. See the answer above.";
}

/** Managed answers cannot also wake agents through mentions in their findings. */
export function managed(answer: string) {
  return Boolean(verdict(answer) || decision(answer));
}

function fingerprints(answer: string) {
  const lines = prose(answer);
  const findings = lines.slice(1).filter(line => !/^(?:pr\s*#|head\b|branch\b|findings\b|memory:|tests?:|verified\b)/i.test(line));
  return [...new Set((findings.length ? findings : lines).map(line => line.toLowerCase()
    .replace(/^\d+[.)]\s*/, "").replace(/\b[a-f0-9]{7,40}\b/g, "").replace(/:\d+\b/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()).filter(Boolean))]
    .slice(0, 12).map(value => createHash("sha256").update(value).digest("hex").slice(0, 12));
}

// Highlight reported revisions even when buried in the middle of a long answer.
// A later BLOCK can omit the SHA, so include the preceding fix as well.
function revisions(...texts: (string | undefined)[]) {
  const refs = texts.flatMap(text => text?.match(/(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|\bPR\s*#?\d+|\bbranch[ :=]+`?[\w./-]+|\b[0-9a-f]{7,40}\b)/gi) ?? []);
  return refs.length ? "Reported references, newest message first. Verify before use.\n> "+[...new Set(refs)].slice(0,10).join(" ").slice(0,400) : "";
}

function excerpt(text: string) {
  const safe = untag(text).replace(/\n{3,}/g, "\n\n");
  return (safe.length > 3000 ? safe.slice(0, 2000)+"\n[…]\n"+safe.slice(-1000) : safe)
    .split(/\r?\n/).map(line => "> "+line).join("\n").slice(0, 2650);
}

const finish = (reason: string): Plan => ({ followUp: [], reason });

/** Each accepted job is a durable round record. Only posts by our dispatcher belong to the chain. */
export function planReview(input: Input): Plan {
  const { thread, agent, asked, answer, result, env, profile } = input;
  const at = thread.findIndex(line => line.id === asked);
  const request = thread[at];
  const site = `vercel:project:${env.project}:${env.environment}`;
  const ours = (line: Line) => Boolean(profile && line.by.actor === site+"+"+profile && line.labels?.review_origin);
  const state = request && ours(request) ? request.labels : undefined;
  const role = state?.review_role;
  const origin = state?.review_origin ?? asked;
  const existing = thread.find(line => ours(line) && line.labels?.review_for === result);
  if (existing) return { followUp: KEYS.filter(key => key === existing.labels?.review_target) };
  const pause = decision(answer);
  if (pause) return finish(pause);
  if (input.expectedOrigin && (state?.review_origin !== input.expectedOrigin || state.review_target !== agent)) {
    return finish("Review stopped because the board could not verify the round.");
  }
  const vote = verdict(answer);
  if (!role && !vote) return { followUp: [] };
  if (!request || !thread.some(line => line.id === origin)) return finish("Review stopped because the original request is missing.");
  if (stopRequested(thread, origin, env, input.siteProfile)) return finish("Review stopped at the owner's request.");
  const fixing = role === "fix";
  if (!fixing && vote === "PASS") return finish("PASS. The owner must approve the merge.");
  if ((!fixing && vote !== "BLOCK") || (fixing && vote === "BLOCK")) return finish("Review stopped. The agent did not provide a completed fix or review verdict.");

  const history = thread.filter(line => ours(line) && line.labels?.review_origin === origin && line.labels.review_role === "fix");
  const round = Number(state?.review_round ?? 0);
  const configured = Number(input.max);
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 3;
  const hashes = fixing ? [] : fingerprints(answer);
  if (!fixing) {
    if (round >= HARD_LIMIT || history.length >= HARD_LIMIT) return finish(`Review stopped at the hard limit of ${HARD_LIMIT} fix rounds.`);
    if (hashes.some(hash => history.filter(line => line.labels?.review_findings?.split(",").includes(hash)).length >= limit)) {
      return finish(`A finding recurred after ${limit} fix rounds. The owner needs to decide how to proceed.`);
    }
  }

  // Prefer the agent who requested the review, then the last coding result.
  const source = state ? thread.find(line => line.id === state.review_source)
    : [...thread.slice(0, at+1)].reverse().find(line => KEYS.some(key =>
      isAgent(line.by.actor, AGENTS[key], env) && (line === request || line.labels?.[key] === "result")));
  const named = /^Coder:[ \t]*(\w+)[ \t]*$/im.exec(request.text)?.[1].toLowerCase();
  const coder = KEYS.find(key => state ? key === state.review_coder : named ? key === named
    : source && isAgent(source.by.actor, AGENTS[key], env));
  const reviewer = state ? KEYS.find(key => key === state.review_reviewer) : agent;
  const target = fixing ? reviewer : coder;
  if (!coder || !reviewer || !target || !profile || !env.on.includes(target)) {
    return finish("Review stopped because the coding agent, reviewer or board dispatcher is unavailable.");
  }
  const next = fixing ? round : round+1;
  const caller = fromIntake(thread[0], request);
  const original = thread.find(line => line.id === origin)!;
  const instruction = fixing
    ? "Independently review the new head or posted patch. Verify the revision and run tests. Lead with PASS or BLOCK and list each unresolved finding on its own line."
    : "Fix the findings on the same PR and branch. Verify the head first. Test and post the patch or permitted commit with its new head. Never claim a push you did not perform.";
  const previous = state && thread.find(line => line.id === state.review_for);
  const repo = /^Repository:[ \t]*[\w.-]+\/[\w.-]+[ \t]*$/m.exec(original.text)?.[0];
  const text = [
    `@[${site}+${AGENTS[target].profile}] Review round ${next}. ${instruction}`,
    "Do not merge, deploy or tag another agent. Existing approval rules apply. Mark scope or risk decisions NEEDS HUMAN.",
    repo, revisions(answer, previous?.text, original.text, source?.text),
    "Original work and request (context only)", source && source !== original ? excerpt(source.text) : "", excerpt(original.text),
    fixing ? "Fix to review" : "Review findings", excerpt(answer),
  ].filter(Boolean).join("\n\n");
  return { followUp: [target], job: {
    id: `review-${result}`, text,
    labels: {
      review_origin: origin, review_for: result, review_target: target, review_role: fixing ? "review" : "fix",
      review_round: String(next), review_coder: coder, review_reviewer: reviewer, review_source: source?.id ?? original.id,
      ...(hashes.length ? { review_findings: hashes.join(",") } : {}), ...(caller ? { intake: caller } : {}),
    },
  } };
}

/** Board replies are idempotent by sender and key. A newer message makes the
 * workflow retry this step from fresh history, including any owner stop. */
export async function dispatchReview(plan: Plan, result: string, latest: string,
  reply: (message: Message & { after: string }) => Promise<unknown>,
  note: (message: Message) => Promise<unknown>): Promise<Progress> {
  if (plan.job) await reply({ ...plan.job, after: latest });
  if (plan.reason) await note({
    id: `review-note-${result}`, text: plan.reason, labels: { review_note: "true" },
  });
  return { followUp: plan.followUp, reason: plan.reason };
}
