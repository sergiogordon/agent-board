"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { type ApprovalRequest, type Level, STANDING_DAYS } from "@/lib/approval";

export type Choice = { plan: string; level: Level; repo: string; project: string; branch: string; op: string; confirm: string };

const field = "h-8 w-full rounded-lg border bg-background px-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring/40";

/** An agent's request to change something, which you review and approve for one job. */
export function Approval({ request, onApprove }: { request: ApprovalRequest; onApprove: (choice: Choice) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState(request.repo);
  const [project, setProject] = useState(request.project);
  const [level, setLevel] = useState<Level>(request.project ? "production" : "changes");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  // What approving this would also cover, asked of the server: it makes the same check as the approval itself, so this only
  // promises what will be recorded (a verified passkey, an explicit fast-forward of an open feature branch, never main).
  const [found, setFound] = useState<{ key: string; branch: string | null } | null>(null);
  const key = `${repo.trim().toLowerCase()}|${level}|${project.trim()}`;
  const standing = found?.key === key ? found.branch : null;
  const sameRepo = repo.trim().toLowerCase() === request.repo.toLowerCase();
  useEffect(() => {
    if (!open || !request.branch || !request.op || level !== "changes" || project.trim() || !sameRepo) return;
    let current = true;
    const query = new URLSearchParams({ id: "preview", preview: "1", plan: request.plan, level, repo: repo.trim(), project: "", branch: request.branch, op: request.op });
    fetch(`/api/approve?${query}`)
      .then((response) => response.json())
      .then((answer) => current && setFound({ key, branch: answer?.standing?.branch ?? null }))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [open, level, project, repo, sameRepo, key, request.branch, request.op, request.plan]);
  const ready = (repo.trim() || project.trim()) && (level === "changes" || confirm === "prod");

  return (
    <div className="mt-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-900 dark:bg-amber-950/40">
      <p className="flex items-center gap-1.5 font-medium">
        <ShieldCheck className="size-4" /> Needs your approval
      </p>
      <p className="mt-1 break-words text-foreground/90">{request.plan}</p>
      {!open ? (
        <Button size="sm" className="mt-2" onClick={() => setOpen(true)}>
          Review
        </Button>
      ) : (
        <form
          className="mt-3 space-y-2.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ready || busy) return;
            setBusy(true);
            setProblem("");
            onApprove({ plan: request.plan, level, repo: repo.trim(), project: project.trim(), branch: request.branch ?? "", op: request.op ?? "", confirm })
              .catch((failure) => setProblem(failure instanceof Error ? failure.message : "Couldn't approve. Try again."))
              .finally(() => setBusy(false));
          }}
        >
          <label className="block">
            <span className="text-xs text-muted-foreground">GitHub repository (owner/name)</span>
            <input value={repo} onChange={(event) => setRepo(event.target.value)} className={field} />
          </label>
          <label className="block">
            <span className="text-xs text-muted-foreground">Vercel project (only to change its settings or move production)</span>
            <input value={project} onChange={(event) => setProject(event.target.value)} className={field} />
          </label>
          <fieldset className="space-y-1">
            <legend className="text-xs text-muted-foreground">How far it can go</legend>
            <label className="flex gap-2">
              <input type="radio" checked={level === "changes"} onChange={() => setLevel("changes")} />
              <span>Changes: pull requests and issues. Pushes code only if GitHub protects main.</span>
            </label>
            <label className="flex gap-2">
              <input type="radio" checked={level === "production"} onChange={() => setLevel("production")} />
              <span>Production: can push to main, merge, and change the Vercel project.</span>
            </label>
          </fieldset>
          {level === "changes" && request.branch && request.op && !project.trim() && sameRepo && (
            <p className="text-xs text-muted-foreground">
              Limited to {request.op === "fast-forward" ? "fast-forwarding" : request.op === "create" ? "creating and pushing to" : "replacing"} <code>{request.branch}</code>: no other branch, pull request, issue or merge.
            </p>
          )}
          {standing && (
            <p className="text-xs text-muted-foreground">
              This approval also covers later fast-forward pushes to <code>{standing}</code> by this agent in this thread, until the branch is merged or closed, or {STANDING_DAYS} days. Main, new branches, force pushes, merges and deploys still need a fresh approval.
            </p>
          )}
          {level === "production" && (
            <label className="block">
              <span className="text-xs font-medium text-destructive">This can change your live site. Type prod to confirm.</span>
              <input value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" className={field} />
            </label>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant={level === "production" ? "destructive" : "default"} disabled={!ready || busy}>
              {busy ? "Approving…" : "Approve one job"}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
          {problem && <p className="text-destructive">{problem}</p>}
        </form>
      )}
    </div>
  );
}
