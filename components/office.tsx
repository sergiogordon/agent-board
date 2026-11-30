"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Maximize2, RotateCw, Trophy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { Office as OfficeData, OfficeAgent, OfficeState } from "@/lib/office";

const OFFICE_URL = (process.env.NEXT_PUBLIC_OFFICE_URL ?? "https://bot-office.nodehub-uno.workers.dev").replace(/\/$/, "");

const SWATCH: Record<string, string> = {
  blue: "#3b82f6",
  yellow: "#eab308",
  green: "#22c55e",
  teal: "#14b8a6",
  navy: "#1e3a8a",
  black: "#3f3f46",
  gray: "#71717a",
  red: "#ef4444",
  orange: "#f97316",
  purple: "#a855f7",
  pink: "#ec4899",
  white: "#d4d4d8",
};

const STATE: Record<OfficeState, { label: string; dot: string; text: string }> = {
  waiting: { label: "Waiting on you", dot: "bg-violet-500", text: "text-violet-700 dark:text-violet-300" },
  error: { label: "Stuck", dot: "bg-red-500", text: "text-red-700 dark:text-red-300" },
  working: { label: "Working", dot: "bg-amber-500", text: "text-amber-700 dark:text-amber-300" },
  done: { label: "Done", dot: "bg-emerald-500", text: "text-emerald-700 dark:text-emerald-300" },
  idle: { label: "Idle", dot: "bg-muted-foreground/40", text: "text-muted-foreground" },
};

function ago(at: number | null, now: number) {
  if (!at) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function initials(agent: OfficeAgent) {
  const words = agent.short.replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

function Seat({ agent, now }: { agent: OfficeAgent; now: number }) {
  const state = STATE[agent.state];
  const live = (agent.state === "working" || agent.state === "waiting") && !agent.stale;
  return (
    <li className="flex items-start gap-3 rounded-lg px-2 py-2 hover:bg-accent/50">
      <span className="relative mt-0.5 shrink-0">
        <span className="flex size-8 items-center justify-center rounded-full text-[11px] font-semibold text-white shadow-sm" style={{ backgroundColor: SWATCH[agent.color] ?? SWATCH.gray }}>
          {initials(agent)}
        </span>
        <span className={cn("absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-background", state.dot, live && "animate-pulse")} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-medium">{agent.short}</span>
          {agent.lead && <span className="rounded bg-muted px-1 text-[10px] uppercase tracking-wide text-muted-foreground">Lead</span>}
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{ago(agent.at, now)}</span>
        </div>
        <p className={cn("text-xs font-medium", state.text)}>
          {state.label}
          {agent.stale && agent.state !== "idle" && agent.state !== "done" ? " · no update lately" : agent.waitingLong ? " · a while" : ""}
          {agent.department ? <span className="font-normal text-muted-foreground"> · {agent.department}</span> : null}
        </p>
        {agent.line && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{agent.line}</p>}
      </div>
    </li>
  );
}

export function Office() {
  const stage = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<OfficeData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [frameKey, setFrameKey] = useState(0);
  const [now, setNow] = useState(0);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/office", { cache: "no-store" });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Couldn't reach the office");
      setData(body);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't reach the office");
    }
    setNow(Date.now());
  }, []);

  // Once when the tab opens, then only when asked: the reload button or a click on the Live bar. No timer.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const agents = data?.agents ?? [];
  const waiting = agents.filter((agent) => agent.state === "waiting").length;
  const working = agents.filter((agent) => agent.state === "working" && !agent.stale).length;
  const nameOf = (id: string) => agents.find((agent) => agent.id === id)?.short ?? "An agent";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] lg:flex-row lg:overflow-hidden">
      <div ref={stage} className="relative flex min-h-[420px] flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#1c1f24] shadow-lg ring-1 ring-black/5 lg:min-h-0">
        <div className="flex shrink-0 items-center gap-2 border-b border-white/10 px-3 py-2">
          <button type="button" title="Refresh who is working" onClick={() => void load()} className="flex items-center gap-1.5 rounded-full bg-emerald-400/10 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wider text-emerald-300">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" /> Live
          </button>
          <span className="text-sm font-medium text-zinc-100">Bot Office</span>
          <span className="hidden text-xs text-zinc-400 sm:inline">
            {working} working · {waiting} waiting on you
          </span>
          <div className="ml-auto flex gap-0.5">
            <Button size="icon-sm" variant="ghost" className="text-zinc-300 hover:bg-white/10 hover:text-white" aria-label="Reload the office" onClick={() => { setLoaded(false); setFrameKey((key) => key + 1); void load(); }}>
              <RotateCw />
            </Button>
            <Button size="icon-sm" variant="ghost" className="text-zinc-300 hover:bg-white/10 hover:text-white" aria-label="Show the office full screen" onClick={() => void stage.current?.requestFullscreen?.()}>
              <Maximize2 />
            </Button>
            <a href={OFFICE_URL} target="_blank" rel="noreferrer" aria-label="Open the office in a new tab" className="inline-flex size-7 items-center justify-center rounded-md text-zinc-300 hover:bg-white/10 hover:text-white [&_svg]:size-4">
              <ExternalLink />
            </a>
          </div>
        </div>
        {!loaded && (
          <div className="absolute inset-x-0 bottom-0 top-11 flex items-center justify-center">
            <span className="text-sm text-zinc-400">Opening the office…</span>
          </div>
        )}
        <iframe
          key={frameKey}
          src={OFFICE_URL}
          title="Bot Office"
          onLoad={() => setLoaded(true)}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin"
          className="relative size-full flex-1 border-0"
        />
      </div>

      <aside className="flex w-full shrink-0 flex-col gap-4 lg:w-80 lg:overflow-y-auto">
        <section className="rounded-xl border bg-card">
          <header className="flex items-center gap-2 border-b px-3 py-2.5">
            <h2 className="text-sm font-medium">On the floor</h2>
            <span className="text-xs text-muted-foreground">{agents.length}</span>
            {waiting > 0 && <span className="ml-auto rounded-full bg-violet-500/10 px-2 py-0.5 text-xs font-medium text-violet-700 dark:text-violet-300">{waiting} need you</span>}
          </header>
          {error && <p className="px-3 py-3 text-sm text-destructive">{error}</p>}
          {!data && !error && <p className="px-3 py-3 text-sm text-muted-foreground">Checking who is in…</p>}
          <ul className="p-1">
            {agents.map((agent) => (
              <Seat key={agent.id} agent={agent} now={now} />
            ))}
          </ul>
        </section>

        {data?.usage && (
          <section className="rounded-xl border bg-card px-3 py-3">
            <div className="flex items-baseline justify-between text-sm">
              <h2 className="font-medium">Weekly usage left</h2>
              <span className="tabular-nums">{data.usage.percentLeft}%</span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
              <div className={cn("h-full rounded-full", data.usage.percentLeft < 20 ? "bg-red-500" : data.usage.percentLeft < 50 ? "bg-amber-500" : "bg-emerald-500")} style={{ width: `${Math.min(100, Math.max(0, data.usage.percentLeft))}%` }} />
            </div>
            {data.usage.resetsAt && <p className="mt-1.5 text-xs text-muted-foreground">Resets {new Date(data.usage.resetsAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}</p>}
          </section>
        )}

        {data && data.wins.length > 0 && (
          <section className="rounded-xl border bg-card">
            <header className="flex items-center gap-2 border-b px-3 py-2.5">
              <Trophy className="size-3.5 text-amber-500" />
              <h2 className="text-sm font-medium">Today&rsquo;s wins</h2>
              <span className="text-xs text-muted-foreground">{data.wins.length}</span>
            </header>
            <ol className="space-y-2 px-3 py-3">
              {data.wins.map((win) => (
                <li key={`${win.agent}-${win.at}`} className="flex gap-2 text-xs">
                  <span className="mt-1 size-1.5 shrink-0 rounded-full bg-emerald-500" />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{nameOf(win.agent)}</span> <span className="text-muted-foreground">{win.line}</span>
                  </span>
                  <span className="shrink-0 text-muted-foreground">{ago(win.at, now)}</span>
                </li>
              ))}
            </ol>
          </section>
        )}
      </aside>
    </div>
  );
}
