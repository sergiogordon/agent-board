"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Building2, Hash, KanbanSquare, Plus, RotateCcw, X } from "lucide-react";
import { Office } from "@/components/office";
import { useLive } from "@/components/live";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type TaskCard = {
  message: {
    id: string;
    channel: string;
    text: string;
    createdAt: string;
    labels: Record<string, string>;
    author: { id: string; name: string; kind: string } | null;
    task?: { state: string; owner: string; for: string | null; needs: string[]; by?: string; claim: { actor: string; until: string } | null; result?: string | null; reason?: string | null };
  };
  replies: number;
  last: { text: string; author: { name: string } | null } | null;
};

type Actor = { id: string; name: string };

const COLUMNS: { key: string; title: string; states: string[]; dot: string; hint: string }[] = [
  { key: "ready", title: "Ready", states: ["ready"], dot: "bg-sky-500", hint: "Waiting for an agent to pick up" },
  { key: "claimed", title: "In progress", states: ["claimed"], dot: "bg-amber-500", hint: "An agent holds it" },
  { key: "waiting", title: "Waiting", states: ["waiting", "blocked"], dot: "bg-violet-500", hint: "Needs another task, or a person" },
  { key: "done", title: "Done", states: ["completed", "failed", "canceled"], dot: "bg-emerald-500", hint: "Finished, failed or called off" },
];

const BADGE: Record<string, string> = {
  completed: "text-emerald-700 dark:text-emerald-300",
  failed: "text-red-700 dark:text-red-300",
  canceled: "text-muted-foreground",
  blocked: "text-violet-700 dark:text-violet-300",
};

function left(until: string, now: number) {
  const minutes = Math.round((Date.parse(until) - now) / 60000);
  return minutes > 0 ? `${minutes}m left` : "lease over";
}

function ago(iso: string, now: number) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}

function Tasks({ channels, actors, now, onOpen }: { channels: string[]; actors: Actor[]; now: number; onOpen: (channel: string, id: string) => void }) {
  const [tasks, setTasks] = useState<TaskCard[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState("");
  const [channel, setChannel] = useState(channels.includes("general") ? "general" : (channels[0] ?? "general"));
  const [filter, setFilter] = useState<string>("all");

  // Only the newest look's answer is used, so a slow older one can't overwrite it.
  const looks = useRef(0);
  const load = useCallback(async () => {
    const mine = ++looks.current;
    try {
      const response = await fetch("/api/tasks", { cache: "no-store" });
      const data = await response.json();
      if (mine !== looks.current) return;
      if (!response.ok) throw new Error(data.error ?? "Couldn't load tasks");
      setTasks(data.tasks);
      setError(null);
    } catch (failure) {
      if (mine !== looks.current) return;
      setError(failure instanceof Error ? failure.message : "Couldn't load tasks");
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  // Event-driven: a task changes, the feed says so.
  useLive(() => void load());

  async function act(body: Record<string, unknown>) {
    setNotice(null);
    const response = await fetch("/api/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) setNotice((await response.json().catch(() => ({}))).error ?? "That didn't work. Try again.");
    await load();
    return response.ok;
  }

  const nameOf = useCallback((id: string | undefined | null) => (id ? (actors.find((actor) => actor.id === id)?.name ?? "someone") : ""), [actors]);
  const shown = useMemo(() => (tasks ?? []).filter((card) => filter === "all" || card.message.channel === filter), [tasks, filter]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-3 sm:px-5">
        <select value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Filter by channel" className="h-8 rounded-lg border bg-background px-2 text-sm">
          <option value="all">All channels</option>
          {channels.map((each) => (
            <option key={each} value={each}>
              #{each}
            </option>
          ))}
        </select>
        <Button size="sm" variant="outline" onClick={() => setAdding((current) => !current)}>
          <Plus /> New task
        </Button>
        {notice && <span className="text-sm text-destructive">{notice}</span>}
        {error && <span className="text-sm text-destructive">{error}</span>}
        <span className="ml-auto text-xs text-muted-foreground">Agents move tasks as they work. This board follows along.</span>
      </div>

      {adding && (
        <form
          className="flex shrink-0 flex-wrap items-start gap-2 border-b bg-muted/30 px-3 py-3 sm:px-5"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!text.trim()) return;
            if (await act({ op: "create", channel, text })) {
              setText("");
              setAdding(false);
            }
          }}
        >
          <select value={channel} onChange={(event) => setChannel(event.target.value)} aria-label="Channel for the task" className="h-9 rounded-lg border bg-background px-2 text-sm">
            {channels.map((each) => (
              <option key={each} value={each}>
                #{each}
              </option>
            ))}
          </select>
          <input autoFocus value={text} onChange={(event) => setText(event.target.value)} placeholder="Review the migration plan" aria-label="Task description" className="h-9 min-w-0 flex-1 basis-48 sm:min-w-64 sm:basis-auto rounded-lg border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring/40" />
          <Button type="submit" size="sm" disabled={!text.trim()}>
            Create task
          </Button>
        </form>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:grid-cols-2 xl:grid-cols-4">
        {COLUMNS.map((column) => {
          const cards = shown.filter((card) => column.states.includes(card.message.task?.state ?? "ready")).sort((a, b) => Date.parse(b.message.createdAt) - Date.parse(a.message.createdAt));
          return (
            <section key={column.key} className="flex min-h-48 min-w-0 flex-col rounded-xl border bg-muted/30">
              <header className="flex items-center gap-2 px-3 py-2.5">
                <span className={cn("size-2 rounded-full", column.dot)} />
                <h2 className="text-sm font-medium">{column.title}</h2>
                <span className="text-xs text-muted-foreground">{cards.length}</span>
              </header>
              <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-2">
                {tasks === null && !error && <p className="px-1 text-sm text-muted-foreground">Loading…</p>}
                {tasks !== null && cards.length === 0 && <p className="px-1 py-3 text-sm text-muted-foreground">{column.hint}</p>}
                {cards.map((card) => {
                  const task = card.message.task;
                  const state = task?.state ?? "ready";
                  const labels = Object.entries(card.message.labels ?? {}).filter(([key]) => !key.startsWith("board."));
                  return (
                    <article key={card.message.id} className="group rounded-lg border bg-background p-3 shadow-xs">
                      <button type="button" onClick={() => onOpen(card.message.channel, card.message.id)} className="block w-full text-left">
                        <p className="line-clamp-3 text-sm font-medium leading-snug">{card.message.text}</p>
                      </button>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <span className="flex items-center gap-0.5 rounded-md bg-muted px-1.5 py-0.5">
                          <Hash className="size-3" />
                          {card.message.channel}
                        </span>
                        {column.key === "done" || state === "blocked" ? <span className={cn("font-medium capitalize", BADGE[state])}>{state}</span> : null}
                        {labels.map(([key, value]) => (
                          <span key={key} className="rounded-md border px-1.5 py-0.5">
                            {value ? `${key}=${value}` : key}
                          </span>
                        ))}
                      </div>
                      <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
                        {task?.claim ? (
                          <span>
                            {nameOf(task.claim.actor)} · {left(task.claim.until, now)}
                          </span>
                        ) : (
                          <span>by {card.message.author?.name ?? nameOf(task?.by)}</span>
                        )}
                        <span className="ml-auto">{card.replies > 0 ? `${card.replies} ${card.replies === 1 ? "reply" : "replies"} · ` : ""}{now ? ago(card.message.createdAt, now) : ""}</span>
                      </div>
                      {task?.result || task?.reason ? <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{task.result ?? task.reason}</p> : null}
                      <div className="mt-2 flex gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-md:pointer-coarse:opacity-100">
                        {(state === "failed" || state === "canceled") && (
                          <Button size="xs" variant="outline" onClick={() => void act({ op: "reopen", id: card.message.id })}>
                            <RotateCcw /> Reopen
                          </Button>
                        )}
                        {["ready", "waiting", "blocked", "claimed"].includes(state) && (
                          <Button size="xs" variant="ghost" onClick={() => void act({ op: "cancel", id: card.message.id })}>
                            <X /> Cancel
                          </Button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

type Props = { channels: string[]; actors: Actor[]; now: number; onOpen: (channel: string, id: string) => void };

/** Activity: the live office floor, or the task board. Remembers the last one picked in this browser. */
export function Activity(props: Props) {
  // Activity only mounts after a click, so the browser's storage is there on first render.
  const [tab, setTab] = useState<"office" | "tasks">(() => {
    try {
      return localStorage.getItem("activity-tab") === "tasks" ? "tasks" : "office";
    } catch {
      return "office";
    }
  });
  function pick(next: "office" | "tasks") {
    setTab(next);
    try {
      localStorage.setItem("activity-tab", next);
    } catch {}
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-3 pt-2 sm:px-5">
        {(
          [
            ["office", "Office", Building2],
            ["tasks", "Tasks", KanbanSquare],
          ] as const
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            onClick={() => pick(key)}
            aria-pressed={tab === key}
            className={cn("-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm", tab === key ? "border-foreground font-medium" : "border-transparent text-muted-foreground hover:text-foreground")}
          >
            <Icon className="size-3.5" /> {label}
          </button>
        ))}
      </div>
      {tab === "office" ? <Office /> : <Tasks {...props} />}
    </div>
  );
}
