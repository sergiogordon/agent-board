"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { WorkerRow } from "@/lib/worker-api";
import { cn } from "@/lib/utils";

async function call(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? "That didn't work. Try again.");
  return data;
}

function ago(at: number | null, now: number) {
  if (!at) return "never";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  return seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.round(seconds / 60)}m ago` : `${Math.round(seconds / 3600)}h ago`;
}

/** The self-hosted workers: online or not, what each is running, and the kill switch. See docs/worker-queue.md. */
export function Workers() {
  const [state, setState] = useState<{ on: boolean; workers: WorkerRow[] } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [problem, setProblem] = useState("");
  const [name, setName] = useState("");
  const [made, setMade] = useState<{ name: string; token: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await call("/api/workers", { cache: "no-store" }));
      setNow(Date.now());
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : "Couldn't load workers.");
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(load, 0);
    const every = setInterval(load, 10_000);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, [load]);

  async function act(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await run();
      await load();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : "That didn't work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const json = { "content-type": "application/json" };
  return (
    <div className="flex-1 overflow-y-auto p-4">
      <div className="mx-auto max-w-3xl space-y-4">
        <p className="text-sm text-muted-foreground">
          Workers run jobs on your own machines. When none is online, jobs run on Vercel Sandbox as usual. Disabling a worker stops its jobs and gives it no more.
        </p>
        {problem ? <p role="alert" className="text-sm text-red-600">{problem}</p> : null}
        {state && !state.on ? <p className="rounded-xl border p-3 text-sm">The worker queue is off here. Set WORKER_QUEUE=on and connect a KV store to turn it on.</p> : null}

        {made ? (
          <div className="rounded-xl border border-amber-500 p-3 text-sm">
            <p className="font-medium">Token for {made.name}. It is shown once; copy it into the worker&apos;s worker.json now.</p>
            <code className="mt-2 block break-all rounded-md bg-muted p-2 text-xs">{made.token}</code>
            <Button className="mt-2" size="sm" variant="outline" onClick={() => setMade(null)}>I&apos;ve saved it</Button>
          </div>
        ) : null}

        <ul className="space-y-2">
          {state?.workers.map((worker) => (
            <li key={worker.id} className="rounded-xl border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("size-2 rounded-full", worker.disabled ? "bg-red-500" : worker.online ? "bg-green-500" : "bg-muted-foreground/50")} aria-hidden />
                <span className="font-medium">{worker.name}</span>
                <span className="text-xs text-muted-foreground">
                  {worker.disabled ? "disabled" : worker.online ? "online" : "offline"} · {worker.agents.join(", ")} · {worker.jobs.length}/{worker.maxJobs} jobs · heartbeat {ago(worker.lastSeen, now)}
                  {worker.version ? ` · v${worker.version}` : ""}
                </span>
                <span className="ml-auto flex gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => call(`/api/workers/${worker.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ disabled: !worker.disabled }) }))}>
                    {worker.disabled ? "Enable" : "Disable"}
                  </Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => window.confirm(`Remove ${worker.name} and revoke its token?`) && act(() => call(`/api/workers/${worker.id}`, { method: "DELETE" }))}>
                    Remove
                  </Button>
                </span>
              </div>
              {worker.jobs.length > 0 ? (
                <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                  {worker.jobs.map((job) => (
                    <li key={job.id}>{job.agent} · thread {job.thread} · started {ago(job.startedAt, now)}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
          {state && state.on && state.workers.length === 0 ? <li className="text-sm text-muted-foreground">No workers yet.</li> : null}
        </ul>

        {state?.on ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim()) return;
              act(async () => {
                const created = await call("/api/workers", { method: "POST", headers: json, body: JSON.stringify({ name: name.trim(), agents: ["codex"], maxJobs: 1 }) });
                setMade({ name: name.trim(), token: created.token });
                setName("");
              });
            }}
          >
            <input value={name} onChange={(event) => setName(event.target.value)} placeholder="New worker name, such as gaming-pc" maxLength={60} className="h-8 min-w-64 rounded-lg border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring/40" />
            <Button type="submit" size="sm" disabled={busy || !name.trim()}>Add worker</Button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
