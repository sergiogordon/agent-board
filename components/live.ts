"use client";

import { useEffect, useRef } from "react";
import { type Change, FALLBACK_MS } from "@/lib/live";

/** What a listener is told: a change from the board, or null for "look again" (reconnected, tab visible, slow poll). */
export type Heard = Change | null;
type Listener = (heard: Heard) => void;

const listeners = new Set<Listener>();
let source: EventSource | null = null;
let poll: ReturnType<typeof setInterval> | undefined;
let opened = 0;

function tell(heard: Heard) {
  for (const listener of listeners) listener(heard);
}

function visible() {
  if (document.visibilityState === "visible") tell(null);
}

function connect() {
  source = new EventSource("/api/live");
  source.addEventListener("change", (event) => {
    try {
      tell(JSON.parse((event as MessageEvent<string>).data) as Change);
    } catch {}
  });
  // After a reconnect, events may have been missed: everyone looks again. The first open has nothing to catch up on.
  source.onopen = () => {
    opened += 1;
    if (opened > 1) tell(null);
  };
  // The one slow poll, only while the tab is showing: the stream does the work.
  poll = setInterval(visible, FALLBACK_MS);
  document.addEventListener("visibilitychange", visible);
}

function disconnect() {
  source?.close();
  source = null;
  opened = 0;
  clearInterval(poll);
  document.removeEventListener("visibilitychange", visible);
}

/** Listens to the one shared live feed, which is open while anything listens. Returns how to stop. */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) connect();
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
