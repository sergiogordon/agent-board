import { fail, sameOrigin } from "@/lib/board";
import { createWorker, workersView } from "@/lib/worker-api";
import { workerDeps } from "@/lib/worker-live";

export async function GET() {
  try {
    const deps = workerDeps();
    if (!deps) return Response.json({ on: false, workers: [] }, { headers: { "cache-control": "no-store" } });
    return Response.json({ on: true, workers: await workersView(deps) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}

/** Makes a worker. Its token is in this answer and nowhere else, ever. */
export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Not allowed."), 403);
  const deps = workerDeps();
  if (!deps) return fail(new Error("The worker queue isn't switched on here (WORKER_QUEUE and the KV store)."), 409);
  try {
    const made = await createWorker(deps, await request.json().catch(() => ({})));
    if ("problem" in made) return fail(new Error(made.problem), 400);
    return Response.json(made, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return fail(error);
  }
}
