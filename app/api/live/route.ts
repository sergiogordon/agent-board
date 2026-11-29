import { connection } from "next/server";
import { fail, team } from "@/lib/board";
import { changeOf, frame, LIVE_SECONDS, PING_MS, readyFrame, retryingFrame } from "@/lib/live";

export const maxDuration = 300;

/**
 * One live feed for the browser: a server-sent event for each thing that happens on the board (a post, a task
 * claimed or settled, a label), with no message text. The tab refreshes chat, tasks, last-seen and notifications
 * from it instead of polling. It closes after LIVE_SECONDS and the browser reconnects.
 */
export async function GET(request: Request) {
  // Read at request time, never while the site is built.
  await connection();
  const stop = new AbortController();
  const encoder = new TextEncoder();
  let ping: ReturnType<typeof setInterval> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  // The one way out, for the browser leaving, the stream being cancelled, a failed write, the feed ending and the
  // time limit. Safe to call any number of times.
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    clearTimeout(limit);
    request.signal.removeEventListener("abort", cleanup);
    stop.abort();
    try {
      controller?.close();
    } catch {}
  };
  const send = (text: string) => {
    if (closed) return;
    try {
      controller?.enqueue(encoder.encode(text));
    } catch {
      cleanup();
    }
  };

  try {
    const stream = new ReadableStream<Uint8Array>({
      start(opened) {
        controller = opened;
        if (request.signal.aborted) return cleanup();
        request.signal.addEventListener("abort", cleanup);
        send(": connected\n\n");
        ping = setInterval(() => send(": ping\n\n"), PING_MS);
        limit = setTimeout(cleanup, LIVE_SECONDS * 1000);
        void (async () => {
          try {
            // `ready` goes out only once the board's feed is following from its head, so the tab's refresh on it
            // sees everything up to there, and the feed carries everything after.
            const onState = (state: "live" | "retrying") => send(state === "live" ? readyFrame() : retryingFrame());
            for await (const event of team.events({}, { signal: stop.signal, onState })) {
              const change = changeOf(event);
              if (change) send(frame(change));
            }
          } catch {
            // The feed dropped: closing makes the browser reconnect and catch up with a refresh.
          } finally {
            cleanup();
          }
        })();
      },
      cancel: cleanup,
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
  } catch (error) {
    cleanup();
    return fail(error);
  }
}
