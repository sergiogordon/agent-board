"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Bell, BellOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { subscribe as listen } from "@/components/live";
import { type Mode, type Notice, notices } from "@/lib/notify";
import { cn } from "@/lib/utils";

const KEY = "agent-board.notify";
const CHANGED = "agent-board:notify";

const CHOICES: { mode: Mode; label: string }[] = [
  { mode: "all", label: "Every new message" },
  { mode: "tags", label: "Only tags and approvals" },
  { mode: "off", label: "Off" },
];

function readMode(): Mode {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "all" || saved === "tags" ? saved : "off";
  } catch {
    return "off";
  }
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/**
 * The bell: browser notifications for new messages while the board is open in a tab, and a count in the tab's
 * title. `watching` says whether you're already looking at a message, so it isn't announced.
 */
export function Notifications({ watching, onOpen }: { watching: (notice: Notice) => boolean; onOpen: (notice: Notice) => void }) {
  const mode = useSyncExternalStore(subscribe, readMode, () => "off" as Mode);
  const [menu, setMenu] = useState(false);
  const [problem, setProblem] = useState("");
  const latest = useRef({ watching, onOpen });
  useEffect(() => {
    latest.current = { watching, onOpen };
  });

  useEffect(() => {
    if (mode === "off") return;
    const seen = new Set<string>();
    let first = true;
    let busy = false;
    let again = false;
    // Set when the mode changes or the component goes: a look still in flight then does nothing with its answer.
    const gone = new AbortController();
    let unread = 0;
    const title = document.title.replace(/^\(\d+\) /, "");
    const clear = () => {
      unread = 0;
      document.title = title;
    };

    async function check() {
      // A change heard during a look is looked at once this one ends.
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const response = await fetch("/api/news", { cache: "no-store", signal: gone.signal });
        if (!response.ok) return;
        const data = await response.json();
        if (gone.signal.aborted) return;
        const found = notices(data.messages, seen, data.me, data.names, mode);
        // The first look only learns what's already there.
        if (first) {
          first = false;
          return;
        }
        const fresh = found.filter((notice) => !(document.hasFocus() && latest.current.watching(notice)));
        if (fresh.length === 0) return;
        if (!document.hasFocus()) {
          unread += fresh.length;
          document.title = `(${unread}) ${title}`;
        }
        if (!("Notification" in window) || Notification.permission !== "granted") return;
        // A burst becomes one notification instead of a stack of them.
        const shown = fresh.length > 4 ? [{ ...fresh[fresh.length - 1], id: "burst", title: `${fresh.length} new messages`, body: fresh.map((each) => each.title).slice(-3).join(" · ") }] : fresh;
        for (const notice of shown) {
          const popup = new Notification(notice.title, { body: notice.body, tag: notice.id });
          popup.onclick = () => {
            window.focus();
            popup.close();
            latest.current.onOpen(notice);
          };
        }
      } catch {
        // Offline or signed out: try again on the next tick.
      } finally {
        busy = false;
        if (again && !gone.signal.aborted) {
          again = false;
          void check();
        }
      }
    }

    void check();
    // The shared live feed says when to look; its own slow poll and reconnects cover a dropped stream, in any tab.
    const stop = listen(() => void check());
    window.addEventListener("focus", clear);
    return () => {
      gone.abort();
      stop();
      window.removeEventListener("focus", clear);
      clear();
    };
  }, [mode]);

  async function choose(next: Mode) {
    setProblem("");
    if (next !== "off") {
      if (!("Notification" in window)) return setProblem("This browser can't show notifications.");
      const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (permission !== "granted") return setProblem("Notifications are blocked for this site. Allow them in your browser's site settings, then choose again.");
    }
    try {
      localStorage.setItem(KEY, next);
    } catch {
      return setProblem("This browser won't save the setting.");
    }
    window.dispatchEvent(new Event(CHANGED));
    setMenu(false);
    if (next !== "off") {
      try {
        new Notification("Notifications are on", { body: "You'll hear from the board while it's open in a tab.", tag: "on" });
      } catch {
        setProblem("This browser can't show notifications from a page.");
        setMenu(true);
      }
    }
  }

  return (
    <div className="relative">
      <Button variant="ghost" size="icon" aria-label="Notifications" aria-expanded={menu} title="Notifications" onClick={() => setMenu((open) => !open)}>
        {mode === "off" ? <BellOff /> : <Bell />}
      </Button>
      {menu && (
        <div className="absolute top-full right-0 z-30 mt-2 w-64 rounded-xl border bg-popover p-1 text-sm shadow-lg">
          <p className="px-2 py-1.5 text-xs text-muted-foreground">Notify me in this browser</p>
          {CHOICES.map((choice) => (
            <button key={choice.mode} type="button" aria-pressed={mode === choice.mode} onClick={() => void choose(choice.mode)} className={cn("block w-full rounded-lg px-2 py-1.5 text-left hover:bg-accent", mode === choice.mode && "bg-accent font-medium")}>
              {choice.label}
            </button>
          ))}
          {problem && <p className="px-2 py-1.5 text-xs text-destructive">{problem}</p>}
        </div>
      )}
    </div>
  );
}
