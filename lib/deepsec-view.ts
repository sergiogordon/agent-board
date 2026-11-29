/**
 * What the Deepsec page needs in the browser: types, and filtering and sorting. No imports, so the page can use it
 * (lib/deepsec.ts needs Node's crypto and can't be sent to a browser).
 */
export const SEVERITIES = ["CRITICAL", "HIGH", "HIGH_BUG", "MEDIUM", "LOW"] as const;
export type Severity = (typeof SEVERITIES)[number];
export type State = "open" | "approved" | "dismissed";

/** One time the scan saw a finding: on which pull request, and whether that PR was merged when it did. */
export type Sighting = { repo: string; pr: number; merged: boolean; on: string };

export type Finding = {
  severity: Severity;
  title: string;
  repo: string;
  files: string[];
  /** What it is, why it matters (the realistic risk), what the fix would change, and what it would limit today. */
  what: string;
  why: string;
  change: string;
  limits: string;
  seen: Sighting[];
};

/** The pull request's address, built here from the repo and number: a link is never taken from the scan's text. */
export const prUrl = (repo: string, pr: number) => `https://github.com/${repo}/pull/${pr}`;

export const rank = (severity: Severity) => SEVERITIES.indexOf(severity);

/** One row of the page: a finding and where it stands. */
export type Row = Finding & { id: string; state: State; task: string | null; hash: string };

export type Filter = { state: State | "all"; severity: Severity | "all"; repo: string; pr: string; merged: "all" | "open" | "merged" };
export const NO_FILTER: Filter = { state: "open", severity: "all", repo: "all", pr: "", merged: "all" };

/**
 * Filters and sorts rows. Severity first, then the most recently seen. A finding seen on several pull requests
 * matches a pull-request filter if any of them does, and "open" or "merged" if any of them is.
 */
export function arrange(rows: Row[], filter: Filter): Row[] {
  const pr = filter.pr.trim().replace(/^#/, "");
  const last = (row: Row) => row.seen.reduce((best, each) => (each.on > best ? each.on : best), "");
  return rows
    .filter((row) => filter.state === "all" || row.state === filter.state)
    .filter((row) => filter.severity === "all" || row.severity === filter.severity)
    .filter((row) => filter.repo === "all" || row.seen.some((each) => each.repo === filter.repo) || row.repo === filter.repo)
    .filter((row) => !pr || row.seen.some((each) => String(each.pr) === pr))
    .filter((row) => filter.merged === "all" || row.seen.some((each) => (filter.merged === "merged") === each.merged))
    .sort((a, b) => rank(a.severity) - rank(b.severity) || last(b).localeCompare(last(a)) || a.title.localeCompare(b.title));
}

