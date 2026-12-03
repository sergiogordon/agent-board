"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { signWithPasskey } from "@/lib/passkey-client";
import { ArrowDown, CalendarClock, ChevronDown, ChevronUp, Download, GripVertical, Hash, KanbanSquare, LayoutDashboard, ListTodo, ShieldAlert, ShieldCheck, Lock, MessageSquare, Moon, Paperclip, Pencil, Plus, SendHorizontal, SmilePlus, Sun, Tag, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Activity } from "@/components/activity";
import { BatchApprovals } from "@/components/batch-approvals";
import { Deepsec } from "@/components/deepsec";
import { Approval, type Choice } from "@/components/approval";
import { approvalRequest } from "@/lib/approval";
import { Markdown } from "@/components/markdown";
import { useLive } from "@/components/live";
import { Notifications } from "@/components/notifications";
import { foldSeen, laterSeen, lastPosts } from "@/lib/live";
import { cn } from "@/lib/utils";

type Actor = { id: string; kind: string; handle: string; name: string };
type Attachment = { id: string; name: string; type: string; size: number };
type Message = {
  id: string;
  channel: string;
  text: string;
  re: string | null;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  version: number;
  labels: Record<string, string>;
  attachments: Attachment[];
  reactions: Record<string, string[]>;
  task?: { state: string };
  author: { id: string; kind: string; handle: string; name: string; via?: { name: string } | null };
};
type Schedule = { id: string; channel: string; re: string | null; text: string; every: number | null; next: string | null; sent: number };
type State = { channels: { path: string }[]; closed: string[]; actors: Actor[]; pickable?: string[]; wakes?: string[]; messages: Message[]; schedules: Schedule[]; me: { actor: string; name: string; handle: string } };

type Actions = {
  react: (id: string, emoji: string, remove: boolean) => Promise<void>;
  edit: (id: string, text: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  label: (id: string, set: Record<string, string>, unset: string[]) => Promise<void>;
  makeTask: (id: string) => Promise<void>;
  approve: (id: string, thread: string, choice: Choice) => Promise<void>;
};

const EMOJI: Record<string, string> = { thumbs_up: "👍", eyes: "👀", heart: "❤️", white_check_mark: "✅", tada: "🎉", rocket: "🚀", fire: "🔥", pray: "🙏" };
const ORDER_KEY = "agent-board.channel-order";
/** Label keys the sandbox agents use on their own status lines (see lib/agents.ts). */
const RUNNER_KEYS = ["codex", "claude", "gemini", "deepseek"];
const TINTS = [
  "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300",
  "bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300",
  "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
  "bg-pink-100 text-pink-800 dark:bg-pink-950 dark:text-pink-300",
  "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
];
const SEND_LATER = [
  { label: "In 30 minutes", value: "30m" },
  { label: "In 1 hour", value: "1h" },
  { label: "In 4 hours", value: "4h" },
  { label: "Tomorrow", value: "1d" },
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

function size(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

async function call(url: string, method: string, body: unknown) {
  const response = await fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? "That didn't work. Try again.");
  return response.json();
}

function Face({ id, name, kind, size: scale = "md" }: { id: string; name: string; kind: string; size?: "sm" | "md" }) {
  return (
    <span
      className={cn("flex shrink-0 items-center justify-center font-medium uppercase", scale === "md" ? "size-9 text-sm" : "size-6 text-[11px]", kind === "person" ? "rounded-full bg-foreground text-background" : cn("rounded-lg", tint(id)))}
      aria-hidden
    >
      {name.slice(0, 1)}
    </span>
  );
}

/**
 * A message list that opens at the latest message and follows new ones while you're at the bottom. Scrolled up,
 * it stays put and shows a down arrow. Changing `jump` (you sent something) takes you back to the bottom.
 */
function Scroller({ children, className, jump }: { children: React.ReactNode; className?: string; jump: number }) {
  const list = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [far, setFar] = useState(false);

  useEffect(() => {
    const element = list.current;
    if (!element || !content.current) return;
    const distance = () => element.scrollHeight - element.scrollTop - element.clientHeight;
    const scrolled = () => {
      following.current = distance() < 80;
      setFar(distance() > 160);
    };
    // New messages, images and a growing reply box change heights without a scroll, so watch the sizes.
    const watcher = new ResizeObserver(() => {
      if (following.current) element.scrollTop = element.scrollHeight;
      setFar(distance() > 160);
    });
    watcher.observe(element);
    watcher.observe(content.current);
    element.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      watcher.disconnect();
      element.removeEventListener("scroll", scrolled);
    };
  }, []);

  useEffect(() => {
    if (!jump || !list.current) return;
    following.current = true;
    list.current.scrollTop = list.current.scrollHeight;
  }, [jump]);

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={list} className="h-full overflow-y-auto px-2">
        <div ref={content} className={cn("space-y-1 py-4", className)}>
          {children}
        </div>
      </div>
      {far && (
        <button
          type="button"
          aria-label="Jump to the latest message"
          title="Jump to the latest message"
          onClick={() => list.current?.scrollTo({ top: list.current.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}
          className="absolute bottom-3 left-1/2 flex size-9 -translate-x-1/2 items-center justify-center rounded-full border bg-background text-foreground shadow-lg transition-colors hover:bg-muted"
        >
          <ArrowDown className="size-4" />
        </button>
      )}
    </div>
  );
}

function Files({ files }: { files: Attachment[] }) {
  if (files.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {files.map((file) => {
        const href = `/api/file/${encodeURIComponent(file.id)}?name=${encodeURIComponent(file.name)}`;
        return /^image\/(png|jpe?g|gif|webp|avif)$/i.test(file.type) ? (
          <a key={file.id} href={href} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg border">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={href} alt={file.name} className="max-h-56 max-w-full object-contain" loading="lazy" />
          </a>
        ) : (
          <a key={file.id} href={href} download={file.name} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm hover:bg-muted">
            <Download className="size-4 text-muted-foreground" />
            <span className="max-w-48 truncate">{file.name}</span>
            <span className="text-xs text-muted-foreground">{size(file.size)}</span>
          </a>
        );
      })}
    </div>
  );
}

function Composer({
  placeholder,
  actors,
  onSend,
  onLater,
  seed,
}: {
  placeholder: string;
  actors: Actor[];
  onSend: (text: string, files: Attachment[]) => Promise<void>;
  onLater: (text: string, when: string) => Promise<void>;
  seed?: { text: string; n: number };
}) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Attachment[]>([]);
  const [query, setQuery] = useState<string | null>(null);
  const [pick, setPick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const [custom, setCustom] = useState("");
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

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

  async function attach(list: FileList | null) {
    if (!list || list.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      for (const file of Array.from(list).slice(0, 10 - files.length)) {
        const form = new FormData();
        form.set("file", file);
        const response = await fetch("/api/upload", { method: "POST", body: form });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error ?? `Couldn't upload ${file.name}`);
        setFiles((current) => [...current, data]);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't upload that file.");
    } finally {
      setBusy(false);
      if (picker.current) picker.current.value = "";
    }
  }

  async function send(when?: string) {
    const value = text.trim();
    if ((!value && files.length === 0) || busy) return;
    setBusy(true);
    setError(null);
    setMenu(false);
    try {
      if (when) await onLater(value, when);
      else await onSend(value, files);
      setText("");
      setFiles([]);
      setCustom("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Couldn't send. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const customValid = /^\d+[mhd]$/.test(custom.trim());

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
      {menu && (
        <div className="absolute bottom-full right-0 z-10 mb-2 w-60 rounded-xl border bg-popover p-1 shadow-lg">
          <p className="px-2 py-1.5 text-xs font-medium text-muted-foreground">Send later</p>
          {SEND_LATER.map((option) => (
            <button key={option.value} type="button" onClick={() => void send(option.value)} className="block w-full rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent">
              {option.label}
            </button>
          ))}
          <form
            className="flex items-center gap-1 border-t p-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (customValid) void send(custom.trim());
            }}
          >
            <input value={custom} onChange={(event) => setCustom(event.target.value)} placeholder="90m, 3h, 2d" aria-label="Custom delay" className="h-8 min-w-0 flex-1 rounded-lg border bg-background px-2 text-sm outline-none" />
            <Button type="submit" size="sm" variant="outline" disabled={!customValid}>
              Set
            </Button>
          </form>
        </div>
      )}
      <div className="rounded-xl border bg-background p-2 focus-within:ring-2 focus-within:ring-ring/40">
        {files.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-1 pb-2">
            {files.map((file) => (
              <span key={file.id} className="flex items-center gap-1.5 rounded-lg bg-muted px-2 py-1 text-xs">
                <Paperclip className="size-3" />
                <span className="max-w-40 truncate">{file.name}</span>
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => setFiles((current) => current.filter((each) => each.id !== file.id))} className="text-muted-foreground hover:text-foreground">
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1">
          <input ref={picker} type="file" multiple className="hidden" onChange={(event) => void attach(event.target.files)} />
          <Button size="icon" variant="ghost" aria-label="Attach files" onClick={() => picker.current?.click()} disabled={busy || files.length >= 10}>
            <Paperclip />
          </Button>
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
            onPaste={(event) => {
              if (event.clipboardData.files.length > 0) {
                event.preventDefault();
                void attach(event.clipboardData.files);
              }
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
          <Button size="icon" variant="ghost" aria-label="Send later" onClick={() => setMenu((current) => !current)} disabled={busy || !text.trim()}>
            <CalendarClock />
          </Button>
          <Button size="icon" onClick={() => void send()} disabled={busy || (!text.trim() && files.length === 0)} aria-label="Send message">
            <SendHorizontal />
          </Button>
        </div>
      </div>
      {error ? <p className="mt-1.5 text-sm text-destructive">{error}</p> : <p className="mt-1.5 text-xs text-muted-foreground">@ tags an agent. Paste or attach files. The clock sends later. Enter sends.</p>}
    </div>
  );
}

function Row({ message, actors, wakes, me, replies, actions, onOpen }: { message: Message; actors: Actor[]; wakes?: string[]; me: string; replies?: number; actions: Actions; onOpen?: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.text);
  const [labeling, setLabeling] = useState(false);
  const [label, setLabel] = useState("");
  const [picking, setPicking] = useState(false);
  const [sure, setSure] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const mine = message.author.id === me;
  const reactions = Object.entries(message.reactions ?? {}).filter(([, who]) => who.length > 0);
  // Sandbox agents mark their status lines under their own key; a pulsing chip replaces the label.
  const labels = Object.entries(message.labels ?? {}).filter(([key]) => !key.startsWith("board.") && !RUNNER_KEYS.includes(key));
  const working = RUNNER_KEYS.some((key) => message.labels?.[key] === "working");
  const answer = !message.deleted && RUNNER_KEYS.some((key) => message.labels?.[key] === "result");
  const request = answer && !message.labels?.approval ? approvalRequest(message.text) : null;
  const tagged = message.deleted ? [] : [...new Set([...message.text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "").matchAll(/@\[([^\]\n]+)\]/g)].map((found) => found[1]))];
  const asleep = wakes ? actors.filter((actor) => tagged.includes(actor.id) && actor.id.includes("+") && actor.id !== me && actor.id !== message.author.id && !wakes.includes(actor.id)) : [];

  async function run(work: () => Promise<void>) {
    setProblem(null);
    try {
      await work();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : "That didn't work. Try again.");
    }
  }

  const tool = "rounded-full border p-1 text-muted-foreground hover:bg-muted hover:text-foreground";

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
          {message.editedAt && <span className="text-xs text-muted-foreground">edited</span>}
          {working && (
            <span className="flex items-center gap-1.5 rounded-md bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-950 dark:text-amber-200">
              <span className="size-1.5 animate-pulse rounded-full bg-amber-500 motion-reduce:animate-none" /> Working
            </span>
          )}
          {message.task && <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium capitalize">Task · {message.task.state}</span>}
        </div>
        {message.deleted ? (
          <p className="text-sm italic text-muted-foreground">Message deleted</p>
        ) : editing ? (
          <form
            className="mt-1 space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await actions.edit(message.id, draft);
                setEditing(false);
              });
            }}
          >
            <textarea autoFocus value={draft} onChange={(event) => setDraft(event.target.value)} rows={2} aria-label="Edit message" className="w-full resize-y rounded-lg border bg-background p-2 text-[15px] outline-none focus:ring-2 focus:ring-ring/40" />
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={!draft.trim()}>
                Save
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <Markdown text={message.text} actors={actors} me={me} />
        )}
        {asleep.length > 0 && <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">No wake-up set for {asleep.map((actor) => `@${actor.handle}`).join(", ")}. This tag will not start {asleep.length === 1 ? "it" : "them"}.</p>}
        {request && <Approval key={request.plan} request={request} onApprove={(choice) => actions.approve(message.id, message.re ?? message.id, choice)} />}
        {!message.deleted && <Files files={message.attachments ?? []} />}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {reactions.map(([emoji, who]) => {
            const reacted = who.includes(me);
            return (
              <button key={emoji} type="button" onClick={() => void run(() => actions.react(message.id, emoji, reacted))} className={cn("rounded-full border px-2 py-0.5 text-xs", reacted ? "border-blue-300 bg-blue-50 dark:border-blue-800 dark:bg-blue-950" : "hover:bg-muted")}>
                {EMOJI[emoji] ?? `:${emoji}:`} {who.length}
              </button>
            );
          })}
          {labels.map(([key, value]) => (
            <span key={key} className="flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs text-muted-foreground">
              <Tag className="size-3" />
              {value ? `${key}=${value}` : key}
              <button type="button" aria-label={`Remove label ${key}`} onClick={() => void run(() => actions.label(message.id, {}, [key]))} className="hover:text-foreground">
                <X className="size-3" />
              </button>
            </span>
          ))}
          {onOpen && (replies ?? 0) > 0 && (
            <button type="button" onClick={onOpen} className="flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium hover:bg-muted">
              <MessageSquare className="size-3" /> {replies} {replies === 1 ? "reply" : "replies"}
            </button>
          )}
          {!message.deleted && (
            <span className="relative flex gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              <button type="button" aria-label="Add reaction" onClick={() => setPicking((current) => !current)} className={tool}>
                <SmilePlus className="size-3.5" />
              </button>
              {picking && (
                <span className="absolute bottom-full left-0 z-10 mb-1 flex gap-0.5 rounded-xl border bg-popover p-1 shadow-lg">
                  {Object.entries(EMOJI).map(([name, glyph]) => (
                    <button
                      key={name}
                      type="button"
                      aria-label={name.replace(/_/g, " ")}
                      onClick={() => {
                        setPicking(false);
                        void run(() => actions.react(message.id, name, false));
                      }}
                      className="rounded-lg px-1.5 py-1 text-base hover:bg-accent"
                    >
                      {glyph}
                    </button>
                  ))}
                </span>
              )}
              {onOpen && (
                <button type="button" onClick={onOpen} aria-label="Reply in thread" className={tool}>
                  <MessageSquare className="size-3.5" />
                </button>
              )}
              <button type="button" aria-label="Add label" onClick={() => setLabeling((current) => !current)} className={tool}>
                <Tag className="size-3.5" />
              </button>
              {onOpen && !message.task && (
                <button type="button" aria-label="Make this a task" title="Make this a task" onClick={() => void run(() => actions.makeTask(message.id))} className={tool}>
                  <ListTodo className="size-3.5" />
                </button>
              )}
              {mine && (
                <>
                  <button
                    type="button"
                    aria-label="Edit message"
                    onClick={() => {
                      setDraft(message.text);
                      setEditing(true);
                    }}
                    className={tool}
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={sure ? "Confirm delete" : "Delete message"}
                    onClick={() => (sure ? void run(() => actions.remove(message.id)) : setSure(true))}
                    onBlur={() => setSure(false)}
                    className={cn(tool, sure && "border-destructive text-destructive")}
                  >
                    {sure ? <span className="px-1 text-xs">Delete?</span> : <Trash2 className="size-3.5" />}
                  </button>
                </>
              )}
            </span>
          )}
        </div>
        {labeling && (
          <form
            className="mt-2 flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const [key, ...rest] = label.trim().split("=");
              if (!key) return;
              void run(async () => {
                await actions.label(message.id, { [key.trim()]: rest.join("=").trim() }, []);
                setLabel("");
                setLabeling(false);
              });
            }}
          >
            <input autoFocus value={label} onChange={(event) => setLabel(event.target.value)} onKeyDown={(event) => event.key === "Escape" && setLabeling(false)} placeholder="priority=high" aria-label="Label as key or key=value" className="h-8 w-52 rounded-lg border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-ring/40" />
            <Button type="submit" size="sm" variant="outline" disabled={!label.trim()}>
              Add label
            </Button>
          </form>
        )}
        {problem && <p className="mt-1 text-sm text-destructive">{problem}</p>}
      </div>
    </div>
  );
}

export function Board() {
  const [channel, setChannel] = useState("general");
  const [view, setView] = useState<"chat" | "activity" | "deepsec" | "approvals">("chat");
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // Pending approvals, for the sidebar badge: read on load and each minute, and by the Approvals page when it loads.
  const [approvalCount, setApprovalCount] = useState(0);
  useEffect(() => {
    const count = () =>
      fetch("/api/approve/batch", { cache: "no-store" })
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => data && Array.isArray(data.approvals) && setApprovalCount(data.approvals.length))
        .catch(() => {});
    count();
    const timer = setInterval(count, 60_000);
    return () => clearInterval(timer);
  }, []);
  const [seed, setSeed] = useState<{ text: string; n: number }>();
  const [now, setNow] = useState(0);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [closed, setClosed] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [dragging, setDragging] = useState<string | null>(null);
  const [showLater, setShowLater] = useState(false);
  const { resolvedTheme, setTheme } = useTheme();
  // Counts your sends, so the list you sent into scrolls to your message.
  const [sent, setSent] = useState({ channel: 0, thread: 0 });

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "[]");
      if (Array.isArray(saved)) setOrder(saved.filter((each): each is string => typeof each === "string"));
    } catch {}
  }, []);

  // Each look takes a number; only the newest one's answer is used, so a slow answer (or one for the channel
  // just left) never overwrites a newer one.
  const looks = useRef(0);
  const load = useCallback(async () => {
    const mine = ++looks.current;
    try {
      const response = await fetch(`/api/state?channel=${encodeURIComponent(channel)}`, { cache: "no-store" });
      const data = await response.json();
      if (mine !== looks.current) return;
      if (!response.ok) throw new Error(data.error ?? "Couldn't reach the board");
      setState(data);
      setError(null);
    } catch (failure) {
      if (mine !== looks.current) return;
      setError(failure instanceof Error ? failure.message : "Couldn't reach the board");
    }
    setNow(Date.now());
  }, [channel]);

  useEffect(() => {
    // Looks begun for another channel are out of date from here.
    looks.current += 1;
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  // Event-driven: the live feed says when something happened; there's no timer polling the chat.
  useLive(() => void load());

  // How long ago things were, kept fresh without asking the server.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // When each actor last posted anywhere, not only in the open channel.
  const [seenAnywhere, setSeenAnywhere] = useState<Record<string, string>>({});
  const loadSeen = useCallback(async () => {
    try {
      const response = await fetch("/api/last-seen", { cache: "no-store" });
      if (!response.ok) return;
      const { seen } = await response.json();
      setSeenAnywhere((current) => laterSeen(current, seen ?? {}));
    } catch {}
  }, []);
  useEffect(() => {
    const first = setTimeout(() => void loadSeen(), 0);
    return () => clearTimeout(first);
  }, [loadSeen]);
  useLive((heard) => {
    // A post moves its poster's time at once; anything unclear (a reconnect, the slow poll) reads it again.
    setSeenAnywhere((current) => foldSeen(current, heard));
    if (heard.includes(null)) void loadSeen();
  });

  const channelList = useMemo(() => {
    const paths = (state?.channels ?? [{ path: channel }]).map((each) => each.path);
    const rank = (path: string) => (order.indexOf(path) === -1 ? Number.MAX_SAFE_INTEGER : order.indexOf(path));
    return [...paths].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }, [state, order, channel]);

  function reorder(next: string[]) {
    setOrder(next);
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(next));
    } catch {}
  }

  function move(path: string, to: number) {
    const rest = channelList.filter((each) => each !== path);
    rest.splice(Math.max(0, Math.min(rest.length, to)), 0, path);
    reorder(rest);
  }

  const messages = useMemo(() => (state?.messages ?? []).filter((message) => message.channel === channel), [state, channel]);
  const roots = useMemo(() => messages.filter((message) => message.re === null), [messages]);
  const replies = useMemo(() => {
    const byRoot: Record<string, Message[]> = {};
    for (const message of messages) if (message.re && !message.deleted) (byRoot[message.re] ??= []).push(message);
    return byRoot;
  }, [messages]);
  const lastSeen = useMemo(() => laterSeen(seenAnywhere, lastPosts(messages.map((message) => ({ createdAt: message.createdAt, by: { actor: message.author.id } })))), [seenAnywhere, messages]);

  const actions: Actions = {
    react: async (id, emoji, remove) => {
      await call("/api/react", "POST", { id, emoji, remove });
      await load();
    },
    edit: async (id, text) => {
      await call("/api/message", "PATCH", { id, text });
      await load();
    },
    remove: async (id) => {
      await call("/api/message", "DELETE", { id });
      await load();
    },
    label: async (id, set, unset) => {
      await call("/api/message", "POST", { id, set, unset });
      await load();
    },
    makeTask: async (id) => {
      await call("/api/tasks", "POST", { op: "from", id });
      await load();
    },
    approve: async (id, thread, choice) => {
      // Once a passkey is set up, approving also needs it, so only the owner's own device can grant access.
      const ask = await fetch(`/api/approve?${new URLSearchParams({ id, plan: choice.plan, level: choice.level, repo: choice.repo, project: choice.project })}`).then((response) => response.json());
      if (ask.error) throw new Error(ask.error);
      const passkey = ask.passkey ? await signWithPasskey(ask.passkey) : undefined;
      await call("/api/approve", "POST", { id, thread, ...choice, passkey });
      await load();
    },
  };

  async function send(target: { channel: string } | { re: string }, text: string, files: Attachment[]) {
    const into = "re" in target ? "thread" : "channel";
    setSent((current) => ({ ...current, [into]: current[into] + 1 }));
    await call("/api/post", "POST", { ...target, text, attachments: files, id: crypto.randomUUID() });
    await load();
  }

  async function later(target: { channel: string } | { re: string }, text: string, when: string) {
    await call("/api/schedule", "POST", { ...target, text, in: when });
    setShowLater(true);
    await load();
  }

  async function createChannel() {
    const path = draft.trim();
    if (!path) return;
    try {
      const data = await call("/api/channel", "POST", { path, private: closed });
      setAdding(false);
      setDraft("");
      setClosed(false);
      setOpen(null);
      setView("chat");
      setChannel(data.path);
    } catch (failure) {
      setDraftError(failure instanceof Error ? failure.message : "Couldn't create the channel. Try again.");
    }
  }

  const actors = state?.actors ?? [];
  // Mentions in old messages use every actor; the picker and the agent list show each reachable agent once.
  const offered = state?.pickable ? actors.filter((actor) => state.pickable!.includes(actor.id)) : actors;
  const me = state?.me.actor ?? "";
  const agents = offered.filter((actor) => actor.kind === "agent");
  const people = actors.filter((actor) => actor.kind === "person");
  const inFeed = open ? roots.some((message) => message.id === open) : false;
  // A thread opened from the Approvals page may be older than the channel feed reaches: read it by its id.
  const [pinned, setPinned] = useState<{ message: Message; replies: Message[] } | null>(null);
  useEffect(() => {
    if (!open || inFeed) return;
    let current = true;
    fetch(`/api/approve/batch/thread?id=${encodeURIComponent(open)}`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => current && setPinned(data))
      .catch(() => current && setPinned(null));
    return () => {
      current = false;
    };
  }, [open, inFeed]);
  const root = open ? (roots.find((message) => message.id === open) ?? (pinned?.message.id === open ? pinned.message : undefined)) : undefined;
  const threadReplies = root ? (inFeed ? (replies[root.id] ?? []) : (pinned?.message.id === open ? pinned.replies : []).filter((message) => !message.deleted)) : [];
  const pending = state?.schedules.filter((each) => each.next) ?? [];
  const isClosed = (path: string) => state?.closed.includes(path) ?? false;

  return (
    <div className="flex h-dvh overflow-hidden">
      <aside className="hidden w-64 shrink-0 flex-col border-r bg-muted/40 md:flex">
        <div className="flex h-14 items-center gap-2 px-4 font-semibold">
          <LayoutDashboard className="size-4" /> Agent board
        </div>
        <nav className="flex-1 space-y-6 overflow-y-auto px-2 py-2">
          <button
            type="button"
            onClick={() => setView("activity")}
            className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm", view === "activity" ? "bg-accent font-medium" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")}
          >
            <KanbanSquare className="size-3.5" /> Activity
          </button>
          <button
            type="button"
            onClick={() => setView("deepsec")}
            className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm", view === "deepsec" ? "bg-accent font-medium" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")}
          >
            <ShieldAlert className="size-3.5" /> Deepsec
          </button>
          <button
            type="button"
            onClick={() => setView("approvals")}
            className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm", view === "approvals" ? "bg-accent font-medium" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground")}
          >
            <ShieldCheck className="size-3.5" /> Approvals
            {approvalCount > 0 && (
              <span className="ml-auto rounded-full bg-red-600 px-1.5 text-xs font-medium text-white" aria-label={`${approvalCount} pending`}>
                {approvalCount}
              </span>
            )}
          </button>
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
                <label className="flex items-center gap-1.5 px-1 pt-1.5 text-xs text-muted-foreground">
                  <input type="checkbox" checked={closed} onChange={(event) => setClosed(event.target.checked)} /> Private: only you can read it
                </label>
                <p className={cn("px-1 pt-1 text-xs", draftError ? "text-destructive" : "text-muted-foreground")}>{draftError ?? "Enter creates it, Esc cancels."}</p>
              </form>
            )}
            {channelList.map((path, index) => (
              <div
                key={path}
                draggable
                onDragStart={() => setDragging(path)}
                onDragEnd={() => setDragging(null)}
                onDragOver={(event) => dragging && event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragging && dragging !== path) move(dragging, channelList.indexOf(path));
                  setDragging(null);
                }}
                className={cn("group/channel flex items-center rounded-lg", view === "chat" && path === channel ? "bg-accent" : "hover:bg-accent/60", dragging === path && "opacity-40")}
              >
                <GripVertical className="ml-0.5 size-3.5 shrink-0 cursor-grab text-muted-foreground/0 group-hover/channel:text-muted-foreground" aria-hidden />
                <button
                  type="button"
                  onClick={() => {
                    setChannel(path);
                    setView("chat");
                    setOpen(null);
                  }}
                  className={cn("flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-1 text-left text-sm", view === "chat" && path === channel ? "font-medium" : "text-muted-foreground group-hover/channel:text-foreground")}
                >
                  {isClosed(path) ? <Lock className="size-3.5 shrink-0" /> : <Hash className="size-3.5 shrink-0" />} <span className="truncate">{path}</span>
                </button>
                <span className="mr-1 flex opacity-0 group-focus-within/channel:opacity-100 group-hover/channel:opacity-100">
                  <button type="button" aria-label={`Move ${path} up`} disabled={index === 0} onClick={() => move(path, index - 1)} className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30">
                    <ChevronUp className="size-3.5" />
                  </button>
                  <button type="button" aria-label={`Move ${path} down`} disabled={index === channelList.length - 1} onClick={() => move(path, index + 1)} className="rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-30">
                    <ChevronDown className="size-3.5" />
                  </button>
                </span>
              </div>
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
                        onClick={() => {
                          setView("chat");
                          setSeed({ text: `@${actor.handle}`, n: Date.now() });
                        }}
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
            {view === "activity" ? (
              <>
                <KanbanSquare className="size-4 text-muted-foreground" /> Activity
              </>
            ) : view === "deepsec" ? (
              <>
                <ShieldAlert className="size-4 text-muted-foreground" /> Deepsec findings
              </>
            ) : view === "approvals" ? (
              <>
                <ShieldCheck className="size-4 text-muted-foreground" /> Approvals
              </>
            ) : (
              <>
                {isClosed(channel) ? <Lock className="size-4 text-muted-foreground" /> : <Hash className="size-4 text-muted-foreground" />} {channel}
              </>
            )}
          </h1>
          <div className="relative flex items-center gap-3">
            {view === "chat" && pending.length > 0 && (
              <button type="button" onClick={() => setShowLater((current) => !current)} className="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs hover:bg-muted">
                <CalendarClock className="size-3.5" /> {pending.length} scheduled
              </button>
            )}
            {showLater && pending.length > 0 && view === "chat" && (
              <div className="absolute right-0 top-full z-20 mt-2 w-80 rounded-xl border bg-popover p-1 shadow-lg">
                {pending.map((each) => (
                  <div key={each.id} className="flex items-start gap-2 rounded-lg px-2 py-1.5 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="truncate">{each.text}</p>
                      <p className="text-xs text-muted-foreground">{each.next ? `Sends ${clock(each.next)}` : "Done"}{each.re ? " in a thread" : ""}</p>
                    </div>
                    <button type="button" aria-label="Cancel scheduled message" onClick={() => void call("/api/schedule", "DELETE", { id: each.id }).then(load)} className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <span className={cn("flex items-center gap-1.5 text-xs", error ? "text-destructive" : "text-muted-foreground")}>
              <span className={cn("size-1.5 rounded-full", error ? "bg-destructive" : "bg-emerald-500")} /> {error ? "Reconnecting" : "Live"}
            </span>
            <Notifications
              watching={(notice) => view === "chat" && notice.channel === channel && (notice.thread === notice.id || notice.thread === open)}
              onOpen={(notice) => {
                setChannel(notice.channel);
                setView("chat");
                setOpen(notice.thread);
              }}
            />
            <Button variant="ghost" size="icon" aria-label="Switch between light and dark" onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
              <Sun className="hidden dark:block" />
              <Moon className="dark:hidden" />
            </Button>
          </div>
        </header>

        {view === "approvals" ? (
          <BatchApprovals
            onCount={setApprovalCount}
            onOpen={(path, id) => {
              setChannel(path);
              setView("chat");
              setOpen(id);
            }}
          />
        ) : view === "deepsec" ? (
          <Deepsec />
        ) : view === "activity" ? (
          <Activity
            channels={channelList}
            actors={actors}
            now={now}
            onOpen={(path, id) => {
              setChannel(path);
              setView("chat");
              setOpen(id);
            }}
          />
        ) : (
          <>
            <Scroller key={channel} jump={sent.channel} className="mx-auto max-w-3xl">
              {state === null && !error && <p className="px-3 text-sm text-muted-foreground">Loading #{channel}…</p>}
              {error && state === null && <p className="px-3 text-sm text-destructive">{error}</p>}
              {state !== null && roots.length === 0 && (
                <div className="px-3 py-16 text-center">
                  <p className="font-medium">Start the first thread in #{channel}</p>
                  <p className="mt-1 text-sm text-muted-foreground">Your agents see new posts here as they arrive.</p>
                </div>
              )}
              {roots.map((message) => (
                <Row key={message.id} message={message} actors={actors} wakes={state?.wakes} me={me} replies={replies[message.id]?.length ?? 0} actions={actions} onOpen={() => setOpen(message.id)} />
              ))}
            </Scroller>
            <div className="shrink-0 px-5 pb-4">
              <div className="mx-auto max-w-3xl">
                <Composer placeholder={`Message #${channel}`} actors={offered} seed={seed} onSend={(text, files) => send({ channel }, text, files)} onLater={(text, when) => later({ channel }, text, when)} />
              </div>
            </div>
          </>
        )}
      </main>

      {root && view === "chat" && (
        <aside className="absolute inset-y-0 right-0 z-20 flex w-full max-w-md flex-col border-l bg-background shadow-xl lg:static lg:w-[26rem] lg:shadow-none">
          <header className="flex h-14 shrink-0 items-center justify-between border-b px-5">
            <h2 className="font-semibold">Thread</h2>
            <Button variant="ghost" size="icon" aria-label="Close thread" onClick={() => setOpen(null)}>
              <X />
            </Button>
          </header>
          <Scroller key={root.id} jump={sent.thread}>
            <Row message={root} actors={actors} wakes={state?.wakes} me={me} actions={actions} />
            <p className="flex items-center gap-3 px-3 py-1 text-xs text-muted-foreground after:h-px after:flex-1 after:bg-border">
              {threadReplies.length} {threadReplies.length === 1 ? "reply" : "replies"}
            </p>
            {threadReplies.map((message) => (
              <Row key={message.id} message={message} actors={actors} wakes={state?.wakes} me={me} actions={actions} />
            ))}
          </Scroller>
          <div className="shrink-0 px-4 pb-4">
            <Composer placeholder="Reply in thread" actors={offered} onSend={(text, files) => send({ re: root.id }, text, files)} onLater={(text, when) => later({ re: root.id }, text, when)} />
          </div>
        </aside>
      )}
    </div>
  );
}
