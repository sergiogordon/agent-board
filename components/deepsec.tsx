"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, ExternalLink, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { arrange, type Filter, NO_FILTER, prUrl, type Row, SEVERITIES, type State } from "@/lib/deepsec-view";
import { signWithPasskey } from "@/lib/passkey-client";
import { cn } from "@/lib/utils";

const TONE: Record<string, string> = {
  CRITICAL: "bg-red-600 text-white",
  HIGH: "bg-orange-500 text-white",
  HIGH_BUG: "bg-amber-500 text-black",
  MEDIUM: "bg-yellow-200 text-black",
  LOW: "bg-muted text-foreground",
};

const select = "h-8 rounded-lg border bg-background px-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring/40";

async function call(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "That didn't work. Try again.");
  return data;
}

function Detail({ title, children }: { title: string; children: string }) {
  return (
    <div>
      <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
      <p className="mt-0.5 whitespace-pre-wrap break-words text-sm">{children}</p>
    </div>
  );
}

function Finding({ row, onChanged }: { row: Row; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState("");

  async function decide(decision: "approve" | "dismiss" | "reopen") {
    if (busy) return;
    setBusy(decision);
    setProblem("");
    try {
      // Approving is signed with the owner's passkey, as the Review button is, over exactly what is on screen.
      const ask = decision === "approve" ? await call(`/api/deepsec/decide?${new URLSearchParams({ id: row.id })}`) : null;
      const passkey = ask?.passkey ? await signWithPasskey(ask.passkey) : undefined;
      await call("/api/deepsec/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: row.id, decision, hash: row.hash, passkey }) });
      onChanged();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : "That didn't work. Try again.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <li className="rounded-xl border p-3">
      <button type="button" className="flex w-full items-start gap-2 text-left" onClick={() => setOpen((current) => !current)} aria-expanded={open}>
        <span className={cn("mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold", TONE[row.severity])}>{row.severity}</span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium">{row.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {row.repo} · {row.seen.map((each) => `#${each.pr} ${each.merged ? "merged" : "open"}`).join(", ")}
          </span>
        </span>
        {row.state !== "open" && <span className="shrink-0 text-xs text-muted-foreground">{row.state === "approved" ? "Fix approved" : "Dismissed"}</span>}
        {open ? <ChevronUp className="mt-0.5 size-4 shrink-0" /> : <ChevronDown className="mt-0.5 size-4 shrink-0" />}
      </button>
      {open && (
        <div className="mt-3 space-y-3 border-t pt-3">
          <Detail title="What it is">{row.what}</Detail>
          <Detail title="Why it matters">{row.why}</Detail>
          <Detail title="What the fix changes">{row.change}</Detail>
          <Detail title="What it would limit about how we work today">{row.limits}</Detail>
          <div>
            <h4 className="text-xs font-medium text-muted-foreground">Files</h4>
            <ul className="mt-0.5 text-sm">
              {row.files.map((file) => (
                <li key={file} className="break-all font-mono text-xs">
                  {file}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h4 className="text-xs font-medium text-muted-foreground">Seen on</h4>
            <ul className="mt-0.5 space-y-0.5 text-sm">
              {row.seen.map((each) => (
                <li key={`${each.repo}#${each.pr}`}>
                  <a href={prUrl(each.repo, each.pr)} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 underline underline-offset-2">
                    {each.repo}#{each.pr} <ExternalLink className="size-3" />
                  </a>{" "}
                  <span className="text-xs text-muted-foreground">
                    {each.merged ? "merged" : "open"}, scan of {each.on}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {row.state === "open" && (
              <>
                <Button size="sm" disabled={busy !== null} onClick={() => void decide("approve")}>
                  {busy === "approve" ? "Approving…" : "Approve fix"}
                </Button>
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void decide("dismiss")}>
                  {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
                </Button>
              </>
            )}
            {row.state === "dismissed" && (
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void decide("reopen")}>
                Reopen
              </Button>
            )}
            {row.state === "approved" && <span className="text-sm text-muted-foreground">A fix task was made{row.task ? ` (thread ${row.task})` : ""}. Follow it under Activity.</span>}
          </div>
          {problem && <p className="text-sm text-destructive">{problem}</p>}
        </div>
      )}
    </li>
  );
}

/** The nightly Deepsec scan's findings: filter, read what each one means, then approve a fix task or dismiss it. */
export function Deepsec() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [full, setFull] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>(NO_FILTER);

  const load = useCallback(() => {
    call("/api/deepsec")
      .then((data) => {
        setRows(data.rows);
        setFull(Boolean(data.full));
        setError(null);
      })
      .catch((failure) => setError(failure instanceof Error ? failure.message : "Couldn't load the findings."));
  }, []);
  useEffect(load, [load]);

  const repos = useMemo(() => [...new Set((rows ?? []).flatMap((row) => [row.repo, ...row.seen.map((each) => each.repo)]))].sort(), [rows]);
  const shown = useMemo(() => arrange(rows ?? [], filter), [rows, filter]);
  const set = <K extends keyof Filter>(key: K, value: Filter[K]) => setFilter((current) => ({ ...current, [key]: value }));
  const counts = SEVERITIES.map((severity) => [severity, shown.filter((row) => row.severity === severity).length] as const).filter(([, count]) => count > 0);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-5 py-3">
        <select aria-label="Status" className={select} value={filter.state} onChange={(event) => set("state", event.target.value as State | "all")}>
          <option value="open">To review</option>
          <option value="approved">Fix approved</option>
          <option value="dismissed">Dismissed</option>
          <option value="all">All</option>
        </select>
        <select aria-label="Severity" className={select} value={filter.severity} onChange={(event) => set("severity", event.target.value as Filter["severity"])}>
          <option value="all">Any severity</option>
          {SEVERITIES.map((severity) => (
            <option key={severity} value={severity}>
              {severity}
            </option>
          ))}
        </select>
        <select aria-label="Repository" className={select} value={filter.repo} onChange={(event) => set("repo", event.target.value)}>
          <option value="all">Any repo</option>
          {repos.map((repo) => (
            <option key={repo} value={repo}>
              {repo}
            </option>
          ))}
        </select>
        <input aria-label="Pull request number" placeholder="PR #" inputMode="numeric" className={cn(select, "w-20")} value={filter.pr} onChange={(event) => set("pr", event.target.value)} />
        <select aria-label="Open or merged" className={select} value={filter.merged} onChange={(event) => set("merged", event.target.value as Filter["merged"])}>
          <option value="all">Open and merged PRs</option>
          <option value="open">Open PRs</option>
          <option value="merged">Merged PRs</option>
        </select>
        <span className="ml-auto text-xs text-muted-foreground">{counts.length ? counts.map(([severity, count]) => `${count} ${severity}`).join(" · ") : ""}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto max-w-3xl">
          {error && <p className="text-sm text-destructive">{error}</p>}
          {rows === null && !error && <p className="text-sm text-muted-foreground">Loading findings…</p>}
          {rows !== null && shown.length === 0 && (
            <div className="py-16 text-center">
              <ShieldAlert className="mx-auto size-6 text-muted-foreground" />
              <p className="mt-2 font-medium">{rows.length === 0 ? "No findings saved yet" : "Nothing matches these filters"}</p>
              {rows.length === 0 && <p className="mt-1 text-sm text-muted-foreground">Findings appear after the nightly scan saves them.</p>}
            </div>
          )}
          {full && <p className="mb-2 text-xs text-muted-foreground">Some older findings may not be shown.</p>}
          <ul className="space-y-2">
            {shown.map((row) => (
              <Finding key={row.id} row={row} onChanged={load} />
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
