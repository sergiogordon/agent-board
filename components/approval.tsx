"use client";

import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { roundBranch, type ApprovalRequest, type Level } from "@/lib/approval";

export type Choice = { plan: string; level: Level; repo: string; project: string; confirm: string };

const field = "h-8 w-full rounded-lg border bg-background px-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring/40";

/** An agent's request to change something, for one job or a feature branch review round. */
export function Approval({ request, onApprove }: { request: ApprovalRequest; onApprove: (choice: Choice) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState(request.repo);
  const [project, setProject] = useState(request.project);
  const [level, setLevel] = useState<Level>(request.project ? "production" : "changes");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const branch = level === "changes" && roundBranch(request.plan);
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
            onApprove({ plan: request.plan, level, repo: repo.trim(), project: project.trim(), confirm })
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
              <span>{branch ? `Changes on ${branch} only, including pushes and PR edits until the review verdict.` : "Changes for one job on feature branches, pull requests and issues."}</span>
            </label>
            <label className="flex gap-2">
              <input type="radio" checked={level === "production"} onChange={() => setLevel("production")} />
              <span>Production: can push to main, merge, and change the Vercel project.</span>
            </label>
          </fieldset>
          {level === "production" && (
            <label className="block">
              <span className="text-xs font-medium text-destructive">This can change your live site. Type prod to confirm.</span>
              <input value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" className={field} />
            </label>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant={level === "production" ? "destructive" : "default"} disabled={!ready || busy}>
              {busy ? "Approving…" : branch ? "Approve review round" : "Approve one job"}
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
