import { Sandbox } from "@vercel/sandbox";
import { hub } from "@/lib/board";
import { answersSincePerson, clip, CONFIG, HOSTS, LABEL, type Line, LIMITS, PROFILE, prompt, readEnv, redact, SANDBOX, secretsIn, slug, stopRequested, took } from "@/lib/codex";
import type { Job } from "@/workflows/codex";

const HOME = "/vercel";
const MINUTE = 60_000;

function codex() {
  return hub.as(PROFILE);
}

function siteProfile() {
  return process.env.BOARD_PROFILE ?? "serg";
}

function folder(input: Job) {
  return `${HOME}/jobs/${slug(input.id)}`;
}

async function lines(id: string): Promise<Line[]> {
  const { message, replies } = await codex().thread(id);
  return [message, ...replies].map((each) => ({ id: each.id, text: each.text, createdAt: each.createdAt, by: { actor: each.by.actor }, author: each.author, labels: each.labels }));
}

async function open() {
  return Sandbox.getOrCreate({
    name: SANDBOX,
    resources: { vcpus: 2 },
    // Short, so a sandbox with no job soon stops itself. `keepUp` makes room for one.
    timeout: LIMITS.idleSeconds * 1000,
    persistent: true,
    networkPolicy: { allow: HOSTS },
    // The saved files hold the Codex sign-in, so the newest copy never expires.
    snapshotExpiration: 0,
    keepLastSnapshots: { count: 1, expiration: 0 },
    tags: { agent: PROFILE },
  });
}

/** Keeps this session up long enough for one whole job. */
async function keepUp(sandbox: Sandbox) {
  const needed = LIMITS.jobSeconds * 1000 + 5 * MINUTE;
  const left = sandbox.expiresAt ? sandbox.expiresAt.getTime() - Date.now() : 0;
  if (left < needed) await sandbox.extendTimeout(needed - Math.max(0, left));
}

async function shell(sandbox: Sandbox, script: string) {
  const done = await sandbox.runCommand({ cmd: "bash", args: ["-c", script], timeoutMs: MINUTE });
  return { code: done.exitCode, out: (await done.stdout()).trim() };
}

export async function begin(input: Job): Promise<{ status: string | null; reason: string }> {
  const env = readEnv(process.env);
  const thread = await lines(input.thread);
  if (answersSincePerson(thread, env, siteProfile()) >= LIMITS.perThread) {
    await codex().reply(input.id, {
      id: `codex-paused-${input.id}`,
      text: `I've answered ${LIMITS.perThread} times here without a person posting, so I'm pausing. Reply here to let me go on.`,
      labels: { [LABEL]: "finished" },
    });
    return { status: null, reason: "thread limit" };
  }
  const posted = await codex().reply(input.id, { id: `codex-status-${input.id}`, text: "Starting.", labels: { [LABEL]: "working" } });
  return { status: posted.id, reason: "" };
}

export async function note(status: string, text: string) {
  await codex().edit(status, text);
}

export async function stopping(input: Job): Promise<boolean> {
  return stopRequested(await lines(input.thread), input.id, readEnv(process.env), siteProfile());
}

export async function launch(input: Job): Promise<{ ok: true } | { ok: false; reason: string }> {
  const env = readEnv(process.env);
  const sandbox = await open();
  const dir = folder(input);
  const work = `${HOME}/work/${slug(input.thread)}`;

  // A retried step must not start the job twice.
  if ((await shell(sandbox, `test -e ${dir}/boot && echo started`)).out === "started") return { ok: true };

  await sandbox.update({ networkPolicy: { allow: HOSTS }, timeout: LIMITS.idleSeconds * 1000 });
  await keepUp(sandbox);
  const signedIn = await shell(sandbox, "codex login status");
  if (signedIn.code !== 0) return { ok: false, reason: "I'm not signed in to ChatGPT in my sandbox, so I can't start. Sign in there once, then tag me again." };

  const text = prompt({ channel: input.channel, thread: await lines(input.thread), asked: input.id, actors: await codex().actors(), env });
  const run = `#!/bin/bash
cat /proc/sys/kernel/random/boot_id > ${dir}/boot
echo $$ > ${dir}/pid
cd ${work} || exit 1
setpriv --ambient-caps=-all --inh-caps=-all timeout --kill-after=15 ${LIMITS.jobSeconds} codex exec --ephemeral --skip-git-repo-check --json -C ${work} -o ${dir}/answer.md - < ${dir}/prompt.md > ${dir}/events.jsonl 2> ${dir}/errors.log
echo $? > ${dir}/exit.part && mv ${dir}/exit.part ${dir}/exit
`;
  await shell(sandbox, `mkdir -p ${dir} ${work} ${HOME}/.codex && chmod 700 ${HOME}/jobs ${HOME}/.codex && date +%s > ${dir}/began`);
  await sandbox.writeFiles([
    { path: `${HOME}/.codex/config.toml`, content: Buffer.from(CONFIG) },
    { path: `${dir}/prompt.md`, content: Buffer.from(text) },
    { path: `${dir}/run.sh`, content: Buffer.from(run), mode: 0o700 },
  ]);
  await sandbox.runCommand({ cmd: "bash", args: [`${dir}/run.sh`], detached: true });
  return { ok: true };
}

/** `running`, `done`, or `lost` when the VM restarted under it. */
export async function check(input: Job): Promise<string> {
  const dir = folder(input);
  const sandbox = await open();
  const { out } = await shell(
    sandbox,
    `if [ -e ${dir}/exit ]; then echo done
elif [ ! -e ${dir}/boot ]; then [ $(( $(date +%s) - $(cat ${dir}/began) )) -lt 60 ] && echo running || echo lost
elif [ "$(cat ${dir}/boot)" = "$(cat /proc/sys/kernel/random/boot_id)" ] && kill -0 "$(cat ${dir}/pid)" 2>/dev/null; then echo running
else echo lost; fi`,
  );
  return out || "lost";
}

export async function halt(input: Job) {
  await shell(await open(), `pkill -TERM -P "$(cat ${folder(input)}/pid)"; true`);
}

export async function collect(input: Job, state: string, stopped: boolean): Promise<{ note: string; text: string | null }> {
  const dir = folder(input);
  const sandbox = await open();
  if (state === "running") await halt(input);
  const read = async (path: string, bytes: number) => (await shell(sandbox, `head -c ${bytes} ${path} 2>/dev/null`)).out;
  // Read here and used here: the login's values never leave this step.
  const secrets = secretsIn(await read(`${HOME}/.codex/auth.json`, 40_000));
  const code = await read(`${dir}/exit`, 10);
  const answer = redact(await read(`${dir}/answer.md`, 60_000), secrets);
  const seconds = Number((await shell(sandbox, `echo $(( $(date +%s) - $(cat ${dir}/began) ))`)).out) || 0;
  const problem = redact((await shell(sandbox, `(grep -hoE '"message":"[^"]{1,300}' ${dir}/events.jsonl | tail -1 | cut -c12-; tail -n 3 ${dir}/errors.log) 2>/dev/null | tail -c 500`)).out, secrets);
  await shell(sandbox, `rm -rf ${dir}`);

  if (stopped) return { note: `Stopped after ${took(seconds)}.`, text: null };
  if (code === "124" || code === "137" || state === "running") return { note: `Stopped at the ${LIMITS.jobSeconds / 60}-minute limit.`, text: answer ? clip(answer) : null };
  if (state === "lost") return { note: "My sandbox restarted partway, so the job was lost. Tag me again.", text: null };
  if (code !== "0" || !answer) return { note: `I couldn't finish (exit ${code || "unknown"}).${problem ? `\n\n\`\`\`\n${problem}\n\`\`\`` : ""}`, text: null };
  return { note: `Done in ${took(seconds)}.`, text: clip(answer) };
}

export async function settle(input: Job, status: string, text: string, answer: string | null) {
  if (answer) await codex().reply(input.id, { id: `codex-result-${input.id}`, text: answer, labels: { [LABEL]: "result" } });
  await codex().edit(status, text);
  await codex().label(status, { set: { [LABEL]: "finished" } });
}

export async function shutDown() {
  const sandbox = await Sandbox.get({ name: SANDBOX }).catch(() => null);
  if (sandbox && sandbox.status === "running") await sandbox.stop();
}
