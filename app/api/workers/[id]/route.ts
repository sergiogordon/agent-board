import { fail, sameOrigin } from "@/lib/board";
import { removeWorkerById, setWorkerDisabled } from "@/lib/worker-api";
import { workerDeps } from "@/lib/worker-live";

/** The kill switch: `{ "disabled": true }` stops a worker's jobs and gives it no more; `false` lets it back. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!sameOrigin(request)) return fail(new Error("Not allowed."), 403);
  const deps = workerDeps();
  if (!deps) return fail(new Error("The worker queue isn't switched on here."), 409);
  const body = (await request.json().catch(() => ({}))) as { disabled?: unknown };
  if (typeof body.disabled !== "boolean") return fail(new Error("Send { disabled: true or false }."), 400);
  try {
    await setWorkerDisabled(deps, (await params).id, body.disabled);
    return Response.json({ ok: true });
  } catch (error) {
    return fail(error);
  }
}

/** Removes a worker and its token. Its running jobs go back to the queue. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!sameOrigin(request)) return fail(new Error("Not allowed."), 403);
  const deps = workerDeps();
  if (!deps) return fail(new Error("The worker queue isn't switched on here."), 409);
  try {
    await removeWorkerById(deps, (await params).id);
    return Response.json({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
