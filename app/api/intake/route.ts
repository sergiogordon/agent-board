import { AGENTS, readEnv } from "@/lib/agents";
import { fail, hub } from "@/lib/board";
import { openTask } from "@/lib/tasks";
import { checkToken, INTAKE_LABEL, intakeId, intakeProfile, intakeText, MAX_BODY, readIntake } from "@/lib/intake";

/**
 * Starts an agent job from outside the board, such as from the owner's Grok bot. The caller sends
 * `Authorization: Bearer <INTAKE_TOKEN>` and a JSON job; this posts a message that tags the agent, and the board's
 * watcher starts it as it would any tag. It never grants write access. Off until `INTAKE_TOKEN` is set.
 */
export async function POST(request: Request) {
  const token = (process.env.INTAKE_TOKEN ?? "").trim();
  const profile = intakeProfile(process.env.INTAKE_PROFILE, process.env.BOARD_PROFILE ?? "serg");
  if (!token || !profile) return fail(new Error("Intake isn't set up here."), 503);
  if (!checkToken(request.headers.get("authorization"), token)) return fail(new Error("Not allowed."), 401);

  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY) return fail(new Error("That job is too long."), 413);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(new Error("Send a JSON object."), 400);
  }
  const read = readIntake(body);
  if ("problem" in read) return fail(new Error(read.problem), 400);
  const { job } = read;

  const env = readEnv(process.env);
  if (!env.on.includes(job.agent)) return fail(new Error(`${AGENTS[job.agent].name} isn't switched on here.`), 409);

  try {
    const agentActor = `vercel:project:${env.project}:${env.environment}+${AGENTS[job.agent].profile}`;
    const input = { id: intakeId(job), text: intakeText(job, agentActor), labels: { [INTAKE_LABEL]: profile } };
    const writer = hub.as(profile);
    const posted = job.thread ? await writer.reply(job.thread, input) : await writer.post(job.channel, input);
    // So the Tasks tab shows the job. The agent's job claims it and settles it; if it can't be made, the job still runs.
    const task = await openTask(writer.tasks, posted);
    return Response.json({ ok: true, task, id: posted.id, thread: posted.re ?? posted.id, channel: posted.channel, agent: job.agent }, { status: 202 });
  } catch (error) {
    return fail(error);
  }
}
