import { readEnv } from "@/lib/agents";
import { agentOf, refuse } from "@/lib/approvals";
import { intakeActor, servable } from "@/lib/attach";
import { team } from "@/lib/board";
import { intakeProfile } from "@/lib/intake";

const gone = () => new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });

/**
 * A file the site attached to an agent's answer when its job ended, for the caller that started the thread through
 * intake: `GET /api/intake/files/:id?thread=<first message of the thread>`, with the same guard as `POST /api/intake`
 * (setup, then the bearer token). Only an attachment on a live agent result in a live thread the intake profile started
 * is served; anything else is a plain 404. It always downloads, and is never shown or run by a browser.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = refuse(request);
  if (refused) return refused;
  try {
    const { id } = await params;
    const thread = new URL(request.url).searchParams.get("thread");
    if (!thread || thread.length > 128 || id.length > 200) return gone();
    const profile = intakeProfile(process.env.INTAKE_PROFILE, process.env.BOARD_PROFILE ?? "serg");
    if (!profile) return gone();
    const env = readEnv(process.env);
    const { message, replies } = await team.thread(thread);
    if (!servable(message, [message, ...replies], id, intakeActor(env, profile), (each) => agentOf(each, env) !== null)) return gone();
    const upstream = await team.download(id);
    return new Response(upstream.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="job-file.txt"',
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "no-store",
      },
    });
  } catch {
    return gone();
  }
}
