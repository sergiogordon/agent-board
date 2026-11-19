import { fail, sameOrigin, team } from "@/lib/board";

const MAX = 4 * 1024 * 1024; // one request; the board takes bigger files by direct upload

export async function POST(request: Request) {
  if (!sameOrigin(request)) return fail(new Error("Cross-site request refused"), 403);
  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return fail(new Error("Choose a file to attach"), 400);
  if (file.size > MAX) return fail(new Error("Files over 4 MB aren't supported here yet."), 413);
  try {
    const attachment = await team.upload({ data: new Uint8Array(await file.arrayBuffer()), name: file.name, type: file.type || undefined });
    return Response.json(attachment);
  } catch (error) {
    return fail(error);
  }
}
