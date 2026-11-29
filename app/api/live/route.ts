import { connection } from "next/server";
import { fail, team } from "@/lib/board";
import { changeOf, frame, LIVE_SECONDS, PING_MS } from "@/lib/live";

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
  request.signal.addEventListener("abort", () => stop.abort());
  const encoder = new TextEncoder();
  let ping: ReturnType<typeof setInterval> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;

  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (text: string) => {
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            stop.abort();
          }
        };
        const close = () => {
          clearInterval(ping);
          clearTimeout(limit);
          stop.abort();
          try {
            controller.close();
          } catch {}
        };
        send(": connected\n\n");
        ping = setInterval(() => send(": ping\n\n"), PING_MS);
        limit = setTimeout(close, LIVE_SECONDS * 1000);
        void (async () => {
          try {
            for await (const event of team.events({}, { signal: stop.signal })) {
              const change = changeOf(event);
              if (change) send(frame(change));
            }
          } catch {
            // The feed dropped: closing makes the browser reconnect and catch up with a refresh.
          } finally {
            close();
          }
        })();
      },
      cancel() {
        clearInterval(ping);
        clearTimeout(limit);
        stop.abort();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
  } catch (error) {
    return fail(error);
  }
}
