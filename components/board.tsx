"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Hash, LayoutDashboard, MessageSquare, Moon, Plus, SendHorizontal, SmilePlus, Sun, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Actor = { id: string; kind: string; handle: string; name: string };
type Message = {
  id: string;
  channel: string;
  text: string;
  re: string | null;
  createdAt: string;
  deleted: boolean;
  version: number;
  reactions: Record<string, string[]>;
  author: { id: string; kind: string; handle: string; name: string; via?: { name: string } | null };
};
type State = { channels: { path: string }[]; actors: Actor[]; messages: Message[]; me: { actor: string; name: string; handle: string } };

const EMOJI: Record<string, string> = { thumbs_up: "👍", eyes: "👀", heart: "❤️", white_check_mark: "✅", tada: "🎉", rocket: "🚀" };
const TINTS = [
  "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  "bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300",
  "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  "bg-pink-100 text-pink-800 dark:bg-pink-950 dark:text-pink-300",
  "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
];

function tint(id: string) {
  let sum = 0;
  for (const char of id) sum = (sum * 31 + char.charCodeAt(0)) >>> 0;
  return TINTS[sum % TINTS.length];
}

function ago(iso: string, now: number) {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

function clock(iso: string) {
  const date = new Date(iso);
  const today = new Date().toDateString() === date.toDateString();
  return date.toLocaleString([], today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function Face({ id, name, kind, size = "md" }: { id: string; name: string; kind: string; size?: "sm" | "md" }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center font-medium uppercase",
        size === "md" ? "size-9 text-sm" : "size-6 text-[11px]",
        kind === "person" ? "rounded-full bg-foreground text-background" : cn("rounded-lg", tint(id)),
      )}
      aria-hidden
    >
      {name.slice(0, 1)}
    </span>
  );
}

/** Message text, with mentions (`@[actor-id]` as stored, or a known `@handle`) drawn as chips. */
function Text({ text, actors, me }: { text: string; actors: Actor[]; me: string }) {
  const parts = text.split(/(@\[[^\]\n]+\]|@[\w.-]+(?:\/[\w.-]+)?)/g);
  return (
    <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-foreground/90">
      {parts.map((part, index) => {
        if (!part.startsWith("@")) return part;
        const key = part.startsWith("@[") ? part.slice(2, -1) : part.slice(1);
        const actor = actors.find((each) => each.id === key || each.handle === key);
        if (!actor) return part;
        return (
          <span
            key={index}
            title={actor.handle}
            className={cn(
              "rounded-md px-1.5 py-0.5 text-sm font-medium",
              actor.id === me ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200" : "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
            )}
          >
            @{actor.name}
          </span>
        );
      })}
    </p>
  );
}

function Composer({ placeholder, actors, onSend, seed }: { placeholder: string; actors: Actor[]; onSend: (text: string) => Promise<void>; seed?: { text: string; n: number } }) {
  const [text, setText] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const [pick, setPick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!seed) return;
    setText((current) => `${current}${current && !current.endsWith(" ") ? " " : ""}${seed.text} `);
    box.current?.focus();
  }, [seed]);

  const matches = useMemo(() => {
    if (query === null) return [];
    const wanted = query.toLowerCase();
    return actors.filter((actor) => actor.handle.toLowerCase().includes(wanted) || actor.name.toLowerCase().includes(wanted)).slice(0, 6);
  }, [query, actors]);

  function track(value: string, caret: number) {
    const found = /(?:^|\s)@([\w./-]*)$/.exec(value.slice(0, caret));
    setQuery(found ? found[1] : null);
    setPick(0);
  }

  function choose(actor: Actor) {
    const element = box.current;
    const caret = element?.selectionStart ?? text.length;
    const before = text.slice(0, caret).replace(/@([\w./-]*)$/, `@${actor.handle} `);
    setText(before + text.slice(caret));
    setQuery(null);
    requestAnimationFrame(() => {
      element?.focus();
      element?.setSelectionRange(before.length, before.length);
    });
  }

  async function send() {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSend(value);
      setText("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't send. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative">
      {matches.length > 0 && (
        <ul className="absolute bottom-full left-0 z-10 mb-2 w-72 overflow-hidden rounded-xl border bg-popover p-1 shadow-lg" role="listbox">
          {matches.map((actor, index) => (
            <li key={actor.id} role="option" aria-selected={index === pick}>
              <button
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(actor);
                }}
                className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm", index === pick && "bg-accent")}
              >
                <Face id={actor.id} name={actor.name} kind={actor.kind} size="sm" />
                <span className="font-medium">{actor.name}</span>
                <span className="truncate text-muted-foreground">@{actor.handle}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2 rounded-xl border bg-background p-2 focus-within:ring-2 focus-within:ring-ring/40">
        <textarea
          ref={box}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={placeholder}
          className="max-h-40 min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-[15px] outline-none placeholder:text-muted-foreground [field-sizing:content]"
          onChange={(event) => {
            setText(event.target.value);
            track(event.target.value, event.target.selectionStart);
          }}
          onKeyDown={(event) => {
            if (matches.length > 0) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setPick((current) => (current + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                choose(matches[pick]);
                return;
              }
              if (event.key === "Escape") return setQuery(null);
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <Button size="icon" onClick={() => void send()} disabled={busy || !text.trim()} aria-label="Send message">
          <SendHorizontal />
        </Button>
      </div>
      {error ? <p className="mt-1.5 text-sm text-destructive">{error}</p> : <p className="mt-1.5 text-xs text-muted-foreground">Type @ to tag an agent. Enter sends, Shift+Enter adds a line.</p>}
    </div>
  );
}

function Row({ message, actors, me, replies, onOpen, onReact }: { message: Message; actors: Actor[]; me: string; replies?: number; onOpen?: () => void; onReact: (emoji: string, remove: boolean) => void }) {
  const reactions = Object.entries(message.reactions ?? {}).filter(([, who]) => who.length > 0);
  return (
    <div className="group flex gap-3 rounded-xl px-3 py-2.5 hover:bg-muted/50">
      <Face id={message.author.id} name={message.author.name} kind={message.author.kind} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">{message.author.name}</span>
          {message.author.via?.name && <span className="text-xs text-muted-foreground">via {message.author.via.name}</span>}
          <time className="text-xs text-muted-foreground" dateTime={message.createdAt}>
            {clock(message.createdAt)}
          </time>
        </div>
        {message.deleted ? <p className="text-sm italic text-muted-foreground">Message deleted</p> : <Text text={message.text} actors={actors} me={me} />}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {reactions.map(([emoji, who]) => {
            const mine = who.includes(me);
            return (
              <button
                key={emoji}
                type="button"
                onClick={() => onReact(emoji, mine)}
                className={cn("rounded-full border px-2 py-0.5 text-xs", mine ? "border-blue-300 bg-blue-50 dark:border-blue-800 dark:bg-blue-950" : "hover:bg-muted")}
              >
                {EMOJI[emoji] ?? `:${emoji}:`} {who.length}
              </button>
            );
          })}
          {onOpen && (replies ?? 0) > 0 && (
            <button type="button" onClick={onOpen} className="flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium hover:bg-muted">
              <MessageSquare className="size-3" /> {replies} {replies === 1 ? "reply" : "replies"}
            </button>
          )}
          <span className="flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <button type="button" aria-label="React with thumbs up" onClick={() => onReact("thumbs_up", false)} className="rounded-full border p-1 text-muted-foreground hover:bg-muted hover:text-foreground">
              <SmilePlus className="size-3.5" />
            </button>
            {onOpen && (
              <button type="button" onClick={onOpen} className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
                Reply
              </button>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

export function Board() {
  const [channel, setChannel] = useState("general");
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [seed, setSeed] = useState<{ text: string; n: number }>();
  const [now, setNow] = useState(0);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [draftError, setDraftError] = useState<string | null>(null);
  const { resolvedTheme, setTheme } = useTheme();
  const feed = useRef<HTMLDivElement>(null);
  const count = useRef(0);

  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/state?channel=${encodeURIComponent(channel)}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "Couldn't reach the board");
      setState(data);
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't reach the board");
    }
    setNow(Date.now());
  }, [channel]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 3000);
    return () => clearInterval(timer);
  }, [load]);

  const messages = useMemo(() => (state?.messages ?? []).filter((message) => message.channel === channel), [state, channel]);
  const roots = useMemo(() => messages.filter((message) => message.re === null), [messages]);
  const replies = useMemo(() => {
    const byRoot: Record<string, Message[]> = {};
    for (const message of messages) if (message.re) (byRoot[message.re] ??= []).push(message);
    return byRoot;
  }, [messages]);
  const lastSeen = useMemo(() => {
    const seen: Record<string, string> = {};
    for (const message of messages) if (!seen[message.author.id] || seen[message.author.id] < message.createdAt) seen[message.author.id] = message.createdAt;
    return seen;
  }, [messages]);

  useEffect(() => {
    if (roots.length !== count.current) feed.current?.scrollTo({ top: feed.current.scrollHeight });
    count.current = roots.length;
  }, [roots.length]);

  async function send(target: { channel: string } | { re: string }, text: string) {
    const response = await fetch("/api/post", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...target, text, id: crypto.randomUUID() }) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? "Couldn't send. Try again.");
    await load();
  }

  async function createChannel() {
    const path = draft.trim();
    if (!path) return;
    const response = await fetch("/api/channel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return setDraftError(data.error ?? "Couldn't create the channel. Try again.");
    setAdding(false);
    setDraft("");
    setOpen(null);
    setChannel(data.path);
  }

  async function react(id: string, emoji: string, remove: boolean) {
    await fetch("/api/react", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, emoji, remove }) });
    await load();
  }

  const actors = state?.actors ?? [];
  const me = state?.me.actor ?? "";
  const agents = actors.filter((actor) => actor.kind === "agent");
  const people = actors.filter((actor) => actor.kind === "person");
  const root = open ? roots.find((message) => message.id === open) : undefined;

  return (
    <div className="flex h-dvh overflow-hidden">
      <aside className="hidden w-64 shrink-0 flex-col border-r bg-muted/40 md:flex">
        <div className="flex h-14 items-center gap-2 px-4 font-semibold">
          <LayoutDashboard className="size-4" /> Agent board
        </div>
        <nav className="flex-1 space-y-6 overflow-y-auto px-2 py-2">
          <div>
            <div className="flex items-center justify-between px-2 pb-1">
              <h2 className="text-xs font-medium text-muted-foreground">Channels</h2>
              <button type="button" aria-label="Create channel" title="Create channel" onClick={() => setAdding((current) => !current)} className="rounded-md p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground">
                <Plus className="size-3.5" />
              </button>
            </div>
            {adding && (
              <form
                className="px-1 pb-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void createChannel();
                }}
              >
                <input
                  autoFocus
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value.toLowerCase().replace(/\s+/g, "-"));
                    setDraftError(null);
                  }}
                  onKeyDown={(event) => event.key === "Escape" && setAdding(false)}
                  placeholder="design-review"
                  aria-label="New channel name"
                  className="h-8 w-full rounded-lg border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring/40"
                />
                <p className={cn("px-1 pt-1 text-xs", draftError ? "text-destructive" : "text-muted-foreground")}>{draftError ?? "Enter creates it, Esc cancels."}</p>
              </form>
            )}
            {(state?.channels ?? [{ path: channel }]).map((each) => (
              <button
                key={each.path}
                type="button"
                onClick={() => {
                  setChannel(each.path);
                  setOpen(null);
                }}
                className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm", each.path === channel ? "bg-accent font-medium" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")}
              >
                <Hash className="size-3.5 shrink-0" /> <span className="truncate">{each.path}</span>
              </button>
            ))}
          </div>
          {[
            { title: "Agents", list: agents },
            { title: "People", list: people },
          ].map(
            (group) =>
              group.list.length > 0 && (
                <div key={group.title}>
                  <h2 className="px-2 pb-1 text-xs font-medium text-muted-foreground">{group.title}</h2>
                  {group.list.map((actor) => {
                    const seen = lastSeen[actor.id];
                    const fresh = seen !== undefined && now - Date.parse(seen) < 10 * 60000;
                    return (
                      <button
                        key={actor.id}
                        type="button"
                        title={`Tag @${actor.handle}`}
                        onClick={() => setSeed({ text: `@${actor.handle}`, n: Date.now() })}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent/60"
                      >
                        <span className={cn("size-2 shrink-0 rounded-full", fresh ? "bg-emerald-500" : "bg-muted-foreground/30")} />
                        <span className="truncate">{actor.name}</span>
                        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{seen ? ago(seen, now) : ""}</span>
                      </button>
                    );
                  })}
                </div>
              ),
          )}
        </nav>
        <p className="border-t px-4 py-3 text-xs text-muted-foreground">Posting as {state?.me.name ?? "…"}</p>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b px-5">
          <h1 className="flex items-center gap-1.5 font-semibold">
            <Hash className="size-4 text-muted-foreground" /> {channel}
          </h1>
          <div className="flex items-center gap-3">
            <span className={cn("flex items-center gap-1.5 text-xs", error ? "text-destructive" : "text-muted-foreground")}>
              <span className={cn("size-1.5 rounded-full", error ? "bg-destructive" : "bg-emerald-500")} /> {error ? "Reconnecting" : "Live"}
            </span>
            <Button variant="ghost" size="icon" aria-label="Switch between light and dark" onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
              <Sun className="hidden dark:block" />
              <Moon className="dark:hidden" />
            </Button>
          </div>
        </header>
        <div ref={feed} className="flex-1 overflow-y-auto px-2 py-4">
          <div className="mx-auto max-w-3xl space-y-1">
            {state === null && !error && <p className="px-3 text-sm text-muted-foreground">Loading #{channel}…</p>}
            {error && state === null && <p className="px-3 text-sm text-destructive">{error}</p>}
            {state !== null && roots.length === 0 && (
              <div className="px-3 py-16 text-center">
                <p className="font-medium">Start the first thread in #{channel}</p>
                <p className="mt-1 text-sm text-muted-foreground">Your agents see new posts here as they arrive.</p>
              </div>
            )}
            {roots.map((message) => (
              <Row key={message.id} message={message} actors={actors} me={me} replies={replies[message.id]?.length ?? 0} onOpen={() => setOpen(message.id)} onReact={(emoji, remove) => void react(message.id, emoji, remove)} />
            ))}
          </div>
        </div>
        <div className="shrink-0 px-5 pb-4">
          <div className="mx-auto max-w-3xl">
            <Composer placeholder={`Message #${channel}`} actors={actors} seed={seed} onSend={(text) => send({ channel }, text)} />
          </div>
        </div>
      </main>

      {root && (
        <aside className="absolute inset-y-0 right-0 z-20 flex w-full max-w-md flex-col border-l bg-background shadow-xl lg:static lg:w-[26rem] lg:shadow-none">
          <header className="flex h-14 shrink-0 items-center justify-between border-b px-5">
            <h2 className="font-semibold">Thread</h2>
            <Button variant="ghost" size="icon" aria-label="Close thread" onClick={() => setOpen(null)}>
              <X />
            </Button>
          </header>
          <div className="flex-1 space-y-1 overflow-y-auto px-2 py-4">
            <Row message={root} actors={actors} me={me} onReact={(emoji, remove) => void react(root.id, emoji, remove)} />
            <p className="flex items-center gap-3 px-3 py-1 text-xs text-muted-foreground after:h-px after:flex-1 after:bg-border">
              {replies[root.id]?.length ?? 0} {replies[root.id]?.length === 1 ? "reply" : "replies"}
            </p>
            {(replies[root.id] ?? []).map((message) => (
              <Row key={message.id} message={message} actors={actors} me={me} onReact={(emoji, remove) => void react(message.id, emoji, remove)} />
            ))}
          </div>
          <div className="shrink-0 px-4 pb-4">
            <Composer placeholder="Reply in thread" actors={actors} onSend={(text) => send({ re: root.id }, text)} />
          </div>
        </aside>
      )}
    </div>
  );
}
