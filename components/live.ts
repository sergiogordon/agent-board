"use client";

import { useEffect, useRef } from "react";
import { type Change, FALLBACK_MS, HEALTHY_MS, reconnectDelay } from "@/lib/live";

/** What a listener is told: a change from the board, or null for "look again" (reconnected, tab visible, slow poll). */
export type Heard = Change | null;
type Listener = (heard: Heard) => void;

const listeners = new Set<Listener>();
let source: EventSource | null = null;
let poll: ReturnType<typeof setInterval> | undefined;

function tell(heard: Heard) {
  for (const listener of listeners) listener(heard);
}

function visible() {
  if (document.visibilityState === "visible") tell(null);
}

// True while the stream or the board's feed behind it is down: tabs then catch up on the slow timer even hidden,
// so a hidden tab still hears of new messages for its notifications.
let degraded = false;

function tick() {
  if (degraded) tell(null);
  else visible();
}

let retry: ReturnType<typeof setTimeout> | undefined;
let failures = 0;

function connect() {
  const mine = new EventSource("/api/live");
  source = mine;
  let since = 0;
  mine.addEventListener("change", (event) => {
    try {
      tell(JSON.parse((event as MessageEvent<string>).data) as Change);
    } catch {}
  });
  // Everyone looks again on `ready`, sent once the board's feed is following, the first time too: an event between
  // the page's first snapshot and that point would otherwise be missed.
  mine.addEventListener("ready", () => {
    degraded = false;
    tell(null);
  });
  mine.addEventListener("retrying", () => {
    degraded = true;
  });
  mine.onopen = () => {
    since = Date.now();
  };
  // The browser's own reconnect has a fixed pace, so it is replaced: a stream that ran its time comes back after a
  // short random wait, and one that failed backs off, up to 30 seconds.
  mine.onerror = () => {
    mine.close();
    degraded = true;
    if (source !== mine) return;
    failures = since && Date.now() - since >= HEALTHY_MS ? 0 : failures + 1;
    retry = setTimeout(() => {
      if (source === mine) connect();
    }, reconnectDelay(failures, Math.random()));
  };
}

function start() {
  connect();
  // The one slow poll: while the tab is showing, or while the feed is down. The stream does the work otherwise.
  poll = setInterval(tick, FALLBACK_MS);
  document.addEventListener("visibilitychange", visible);
}

function disconnect() {
  source?.close();
  source = null;
  failures = 0;
  degraded = false;
  clearTimeout(retry);
  clearInterval(poll);
  document.removeEventListener("visibilitychange", visible);
}

/** Listens to the one shared live feed, which is open while anything listens. Returns how to stop. */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) disconnect();
  };
}

/** Runs `refresh` when the board changes, at most once per `wait` ms, with every change heard in that time. */
export function useLive(refresh: (heard: Heard[]) => void, wait = 400) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    let batch: Heard[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = subscribe((heard) => {
      batch.push(heard);
      if (timer) return;
      timer = setTimeout(() => {
        const heard = batch;
        batch = [];
        timer = undefined;
        latest.current(heard);
      }, wait);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [wait]);
}
