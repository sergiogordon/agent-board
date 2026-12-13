import { workerDeps } from "@/lib/worker-live";
import { handleWorker } from "@/lib/worker-api";

/** Calls from a worker about the job it holds: `progress` and `finish`. See docs/worker-queue.md. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string; op: string }> }) {
  const { id, op } = await params;
  const deps = workerDeps();
  if (!deps || !["progress", "finish"].includes(op)) return Response.json({ error: "Not found." }, { status: 404 });
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
  const raw = await request.text().catch(() => "");
  if (raw.length > 200_000) return Response.json({ error: "Too long." }, { status: 413 });
  let body: unknown = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return Response.json({ error: "Send JSON." }, { status: 400 });
  }
  try {
    const { status, body: out } = await handleWorker(deps, { op, token, body, job: decodeURIComponent(id) });
    return Response.json(out, { status, headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.error("worker call failed:", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "The board couldn't answer. Try again." }, { status: 503 });
  }
}
