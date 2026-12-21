import type { Line } from "./agents.ts";
import { approvalRequest, type Grant, roundBranch, type Round } from "./approval.ts";
import { sign } from "./github-auth.ts";
import type { IntakeReport } from "./intake.ts";

// Match verdicts in the answer itself. Quoted prompts, examples and test output aren't verdicts.
function review(text: string) {
  const rows = text.replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, "").split(/\r?\n/)
    .map(row => row.trim()
      .replace(/^(?:@(?:\[[^\]]+\]|[\w/-]+)[:,]?\s*)+/, "")
      .replace(/^#{1,6}\s+|\*\*|__/g, "")
      .replace(/^(?:✅|❌|🛑)\s*/, ""))
    .filter(row => row && !/^(?:>|MEMORY:)/i.test(row));
  const verdicts = rows.map(row => row.replace(/^(?:(?:final|review)\s+)?(?:verdict:\s*)?/i, ""));
  const blocks = /^(?:BLOCK|changes[ _-]requested|request[ _-]changes)\b/i;
  const passes = (row: string) =>
    !/^PASS[:. -]+(?:\d+|tests?\b|if\b|once\b|pending\b)/i.test(row) &&
    /^PASS(?:$|[.!, :—–-]$|[.!:—–-]\s|\s+(?:for PR\b|at [\da-f]{7,40}\b|at patch-|[—–-]\s))/i.test(row);
  const blockAt = verdicts.findIndex(row => blocks.test(row));
  const block = blockAt >= 0;
  const lead = verdicts[block ? blockAt : verdicts.findIndex(passes)] ?? rows[0] ?? "";
  const pass = !block && passes(lead);
  const ready = !block && rows.some(row =>
    /^(?:(?:PR|pull request)(?:\s+#?\d+)?(?: is|:)? ready to merge|ready to merge PR #?\d+)(?:$|[.!:]|\s+[—–-]\s|\s+https?:\/\/)/i.test(row));
  const owner = verdicts.some(row => /^(?:BLOCK\b.*?\b)?NEEDS (?:HUMAN|DECISION)\b/i.test(row)) ||
    (block && rows.some(row => /\b(?:review|round) limit (?:reached|exceeded)|\bsame finding .*round limit\b/i.test(row)));
  const details = block ? rows.slice(blockAt + 1) : [];
  const marked = details.filter(row => /^Finding:\s/i.test(row));
  const findings = (marked.length ? marked : details.filter(row => !/^findings:?$/i.test(row)).slice(0, 1))
    .map(row => row.toLowerCase().replace(/^(?:finding:|[-*]|\d+[.)])\s*/, "")
      .replace(/:\d+|\b[a-f0-9]{7,40}\b/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()).filter(Boolean);
  const head = /\bat ([a-f0-9]{7,40}|patch-\w+)\b/i.exec(lead)?.[1].toLowerCase();
  return { block, final: pass || ready || owner, findings, head, pr: /\bPR #?(\d+)\b/i.exec(lead)?.[1] };
}

/** The same finding returning after three fix rounds requires an owner decision. */
export function news(report: IntakeReport, previous: string[] = [], limit = 3): boolean {
  if (report.note || !report.answer?.trim() || report.approval) return true;
  const current = review(report.answer);
  if (current.final) return true;
  if (!current.block || !current.findings.length) return false;
  const counts = new Map<string, number>();
  const heads = current.head ? [current.head] : [];
  for (const text of previous.slice().reverse()) {
    const prior = review(text);
    if (prior.pr && current.pr && prior.pr !== current.pr) continue;
    if (prior.final) break;
    if (!prior.block) continue;
    const head = prior.head;
    if (head) {
      if (heads.some(other => other.startsWith(head) || head.startsWith(other))) continue;
      heads.push(head);
    }
    for (const finding of new Set(prior.findings)) {
      if (!current.findings.includes(finding)) continue;
      const count = (counts.get(finding) ?? 0) + 1;
      if (count >= limit) return true;
      counts.set(finding, count);
    }
  }
  return false;
}

/** The request itself anchors the round. Even an already running job loses its ticket at the verdict. */
export function stillOpen(lines: Line[], round: Round): boolean {
  const start = lines.findIndex(line => line.id === round.asked);
  if (start < 0 || lines[start].labels?.approval === "rejected") return false;
  return !lines.slice(start + 1).some(line => {
    const result = review(line.text);
    return result.block || result.final || /^stop[.!]?$/i.test(line.text.replace(/@\[[^\]]+\]/g, "").trim());
  });
}

// A plain board label or copied approval note cannot authorize a new job. Only the site
// can attest to the approved request, original repository id and exact signed plan.
export function roundLabel(grant: Grant, thread: string, agent: string, secret: string): string | undefined {
  if (!secret || !grant.round || !grant.repo || !grant.repoId || grant.level !== "changes" || grant.project || grant.projectId || grant.teamId ||
      roundBranch(grant.plan) !== grant.round.branch) return;
  const scope = [thread, agent, grant.round.asked, grant.repo.toLowerCase(), grant.repoId, grant.round.branch, grant.plan, grant.level];
  return grant.repoId + "." + sign("review-round\n" + JSON.stringify(scope), secret);
}

export function reuseRound(lines: Line[], job: { thread: string; agent: string; id: string }, secret: string): Grant | undefined {
  const index = lines.findIndex(line => line.id === job.id);
  if (index < 1 || !secret) return;
  for (const line of lines.slice(0, index).reverse()) {
    const receipt = line.labels?.round;
    if (!receipt || line.labels?.approval !== "given") continue;
    const request = approvalRequest(line.text);
    const branch = request && roundBranch(request.plan);
    if (!request || !branch || request.project) continue;
    const round = { branch, asked: line.id };
    const grant: Grant = { level: "changes", plan: request.plan, repo: request.repo, repoId: receipt.split(".")[0], round };
    if (roundLabel(grant, job.thread, job.agent, secret) !== receipt) continue;
    const ask = lines[index].text;
    if (/\b(?:project=|level=production\b)|^(?:merge|deploy|promote|rollback)\b/im.test(ask)) return;
    for (const match of ask.matchAll(/\b(repo(?:sitory)?|branch)\s*[:=]\s*`?([^\s`]+)/gi)) {
      if (match[1].toLowerCase() === "branch" ? match[2] !== branch : match[2].toLowerCase() !== request.repo.toLowerCase()) return;
    }
    return stillOpen(lines, round) ? grant : undefined;
  }
}
