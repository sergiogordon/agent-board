import { getToken } from "@vercel/connect";
import { type NetworkPolicyRule, Sandbox } from "@vercel/sandbox";
import { getVercelOidcToken } from "@vercel/oidc";
import { type Access, accessRules, type Allowed, mayAccess } from "@/lib/access";
import { hub } from "@/lib/board";
import { type Agent, AGENTS, clip, CODEX_CONFIG, label, type Line, LIMITS, prompt, readClaude, readEnv, redact, renewalDue, secretsIn, slug, stopRequested, took } from "@/lib/agents";
import type { Grant } from "@/lib/approval";
import type { Job } from "@/workflows/agent";

const HOME = "/vercel";
const MINUTE = 60_000;
/** What Claude Code holds inside its sandbox. The firewall swaps in the real sign-in on the way out. */
const PLACEHOLDER = "sk-ant-oat01-placeholder-the-firewall-adds-the-real-one";
const GATEWAY = "ai-gateway.vercel.sh";

/** Claude's sign-in as stored, minus any spaces or line breaks a copy from a wrapped terminal adds. */
function claudeToken() {
  return (process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "").replace(/\s+/g, "");
}

function agentOf(input: Job): Agent {
  return AGENTS[input.agent];
}

function me(agent: Agent) {
  return hub.as(agent.profile);
}

function siteProfile() {
  return process.env.BOARD_PROFILE ?? "serg";
}

function folder(input: Job) {
  return `${HOME}/jobs/${slug(input.id)}`;
}

async function lines(agent: Agent, id: string): Promise<Line[]> {
  const { message, replies } = await me(agent).thread(id);
  return [message, ...replies].map((each) => ({ id: each.id, text: each.text, createdAt: each.createdAt, by: { actor: each.by.actor }, author: each.author, labels: each.labels }));
}

/** The site's own Vercel identity, which AI Gateway accepts in place of a key. It lasts about an hour, so each job asks afresh. */
async function gatewayToken() {
  return getVercelOidcToken().catch(() => process.env.VERCEL_OIDC_TOKEN ?? "");
}

/** The read-only sign-ins this agent may use. One that can't be had is left out, and its prompt says so. */
async function accessFor(agent: Agent): Promise<Access> {
  if (!mayAccess(agent.key, process.env)) return {};
  const connector = process.env.AGENT_GITHUB_CONNECTOR?.trim();
  // Asks for a token that outlasts a whole job, so one never expires partway. Connect makes it last as long as
  // asked, which also means it is never served from the library's cache: every call here is a billed request.
  const github = connector
    ? await getToken(connector, { subject: { type: "app" }, validityBufferMs: (LIMITS.jobSeconds + 5 * 60) * 1000 }).catch((error: unknown) => {
        console.warn(`No GitHub token for ${agent.key}: ${error instanceof Error ? error.name : "unknown error"}`);
        return undefined;
      })
    : undefined;
  return { github, vercel: process.env.AGENT_VERCEL_TOKEN?.replace(/\s+/g, "") || undefined };
}

/** Whether GitHub itself refuses direct pushes to the repository's main branch. Unsure counts as no. */
async function mainIsProtected(token: string, repo: string): Promise<boolean> {
  const get = async (path: string) => {
    const response = await fetch(`https://api.github.com/repos/${repo}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
    return response.ok ? response.json() : null;
  };
  try {
    const branch = (await get(""))?.default_branch;
    const rules = branch ? await get(`/rules/branches/${encodeURIComponent(branch)}`) : null;
    return Array.isArray(rules) && rules.some((rule) => rule.type === "pull_request");
  } catch {
    return false;
  }
}

/** An approved job's grant, deciding whether it may push: always for production, otherwise only if main is safe. */
async function allowed(access: Access, grant: Grant | undefined): Promise<Allowed | undefined> {
  if (!grant) return undefined;
  const push = Boolean(grant.repo && access.github) && (grant.level === "production" || (await mainIsProtected(access.github!, grant.repo!)));
  return { ...grant, push };
}

/** The firewall rules. Sign-ins live only here, on Vercel's side, never inside the sandbox. */
async function network(agent: Agent, access: Access = {}, grant?: Allowed) {
  const rules = accessRules(access, grant);
  if (agent.key === "codex" && Object.keys(rules).length === 0) return { allow: agent.hosts };
  const allow: Record<string, NetworkPolicyRule[]> = {};
  for (const each of agent.hosts) allow[each] = [];
  Object.assign(allow, rules);
  if (agent.key !== "codex") {
    const [host, token] = agent.key === "claude" ? ["api.anthropic.com", claudeToken()] : [GATEWAY, await gatewayToken()];
    allow[host] = [{ transform: [{ headers: { authorization: `Bearer ${token}` } }] }];
  }
  return { allow };
}

async function open(agent: Agent) {
  return Sandbox.getOrCreate({
    name: agent.sandbox,
    resources: { vcpus: 2 },
    // Short, so a sandbox with no job soon stops itself. `keepUp` makes room for one.
    timeout: LIMITS.idleSeconds * 1000,
    persistent: true,
    networkPolicy: await network(agent),
    // The saved files hold Codex's sign-in and each thread's work, so the newest copy never expires.
    snapshotExpiration: 0,
    keepLastSnapshots: { count: 1, expiration: 0 },
    tags: { agent: agent.key },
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
  const agent = agentOf(input);
  const posted = await me(agent).reply(input.id, { id: `${agent.key}-status-${input.id}`, text: "Starting.", labels: { [label(agent)]: "working" } });
  return { status: posted.id, reason: "" };
}

export async function note(input: Job, status: string, text: string) {
  await me(agentOf(input)).edit(status, text);
}

export async function stopping(input: Job): Promise<boolean> {
  return stopRequested(await lines(agentOf(input), input.thread), input.id, readEnv(process.env), siteProfile());
}

function command(agent: Agent, dir: string, work: string): string {
  const limit = `timeout --kill-after=15 ${LIMITS.jobSeconds}`;
  if (agent.key === "codex") {
    return `setpriv --ambient-caps=-all --inh-caps=-all ${limit} codex exec --ephemeral --skip-git-repo-check --json -C ${work} -o ${dir}/answer.md - < ${dir}/prompt.md > ${dir}/events.jsonl 2> ${dir}/errors.log`;
  }
  // No sign-in inside: the firewall adds it on the way out. The sandbox is the boundary, so the agent
  // may run commands without asking.
  const quiet = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1";
  const signIn =
    agent.key === "claude"
      ? `CLAUDE_CODE_OAUTH_TOKEN=${PLACEHOLDER}`
      : `ANTHROPIC_BASE_URL=https://${GATEWAY}/claude-code ANTHROPIC_API_KEY= ANTHROPIC_AUTH_TOKEN=placeholder-the-firewall-adds-the-real-one ANTHROPIC_MODEL=${model(agent)} ANTHROPIC_DEFAULT_HAIKU_MODEL=${model(agent)} ANTHROPIC_SMALL_FAST_MODEL=${model(agent)}`;
  return `export ${signIn} ${quiet}
${limit} claude -p --output-format json --permission-mode bypassPermissions < ${dir}/prompt.md > ${dir}/result.json 2> ${dir}/errors.log`;
}

/** A gateway agent's model: its default, unless its `<KEY>_MODEL` env var names another AI Gateway model. */
function model(agent: Agent) {
  const named = (agent.gateway ? process.env[agent.gateway.env] : "")?.trim() ?? "";
  return /^[\w.-]+\/[\w.:-]+$/.test(named) ? named : (agent.gateway?.model ?? "");
}

export async function launch(input: Job): Promise<{ ok: true } | { ok: false; reason: string }> {
  const agent = agentOf(input);
  const env = readEnv(process.env);
  if (agent.gateway && !(await gatewayToken())) return { ok: false, reason: "The site has no Vercel identity to reach AI Gateway with, so I can't start." };
  if (agent.key === "claude") {
    const token = claudeToken();
    if (!token) return { ok: false, reason: "I don't have a Claude sign-in on the site yet, so I can't start." };
    if (!/^sk-ant-oat01-[\w-]{40,}$/.test(token)) return { ok: false, reason: "My Claude sign-in on the site doesn't look right: it should start with sk-ant-oat01- and be one unbroken line. Add it again, then tag me." };
  }
  const sandbox = await open(agent);
  const dir = folder(input);
  const work = `${HOME}/work/${slug(input.thread)}`;

  // A retried step must not start the job twice.
  if ((await shell(sandbox, `test -e ${dir}/boot && echo started`)).out === "started") return { ok: true };

  // Brings the firewall and timeout up to date, including a sign-in replaced since the last job.
  const access = await accessFor(agent);
  const grant = await allowed(access, input.grant);
  await sandbox.update({ networkPolicy: await network(agent, access, grant), timeout: LIMITS.idleSeconds * 1000 });
  await keepUp(sandbox);
  if (agent.key === "codex") {
    const signedIn = await shell(sandbox, "codex login status");
    if (signedIn.code !== 0) return { ok: false, reason: "I'm not signed in to ChatGPT in my sandbox, so I can't start. Sign in there once, then tag me again." };
  }

  const text = prompt({ agent, channel: input.channel, thread: await lines(agent, input.thread), asked: input.id, actors: await me(agent).actors(), env, access, grant });
  const run = `#!/bin/bash
cat /proc/sys/kernel/random/boot_id > ${dir}/boot
echo $$ > ${dir}/pid
cd ${work} || exit 1
${command(agent, dir, work)}
echo $? > ${dir}/exit.part && mv ${dir}/exit.part ${dir}/exit
`;
  await shell(sandbox, `mkdir -p ${dir} ${work} ${HOME}/.codex && chmod 700 ${HOME}/jobs ${HOME}/.codex && date +%s > ${dir}/began`);
  await sandbox.writeFiles([
    ...(agent.key === "codex" ? [{ path: `${HOME}/.codex/config.toml`, content: Buffer.from(CODEX_CONFIG) }] : []),
    { path: `${dir}/prompt.md`, content: Buffer.from(text) },
    { path: `${dir}/run.sh`, content: Buffer.from(run), mode: 0o700 },
  ]);
  await sandbox.runCommand({ cmd: "bash", args: [`${dir}/run.sh`], detached: true });
  return { ok: true };
}

/** `running`, `done`, or `lost` when the VM restarted under it. */
export async function check(input: Job): Promise<string> {
  const dir = folder(input);
  const agent = agentOf(input);
  const sandbox = await open(agent);
  // A gateway agent's Vercel identity lasts about an hour, so a long job renews it. Only every few minutes: each
  // renewal also asks for a GitHub token, and each of those is billed.
  if (agent.gateway && (await shell(sandbox, renewalDue(dir))).out === "due") {
    const access = await accessFor(agent);
    await sandbox
      .update({ networkPolicy: await network(agent, access, await allowed(access, input.grant)) })
      .then(() => shell(sandbox, `date +%s > ${dir}/renewed`))
      .catch(() => {});
  }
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
  await shell(await open(agentOf(input)), `pkill -TERM -P "$(cat ${folder(input)}/pid)"; true`);
}

export async function collect(input: Job, state: string, stopped: boolean): Promise<{ note: string | null; text: string | null }> {
  const agent = agentOf(input);
  const dir = folder(input);
  const sandbox = await open(agent);
  if (state === "running") await halt(input);
  const read = async (path: string, bytes: number) => (await shell(sandbox, `head -c ${bytes} ${path} 2>/dev/null`)).out;
  // Read here and used here: sign-in values never leave this step.
  const signIns = agent.key === "codex" ? secretsIn(await read(`${HOME}/.codex/auth.json`, 40_000)) : [claudeToken(), await gatewayToken()];
  // The GitHub token isn't asked for again here (that's billed): it never entered the sandbox, and `redact`
  // removes anything shaped like one.
  const secrets = [...signIns, process.env.AGENT_VERCEL_TOKEN?.replace(/\s+/g, "") ?? ""];
  const code = await read(`${dir}/exit`, 10);
  let answer = "";
  let problem = "";
  if (agent.harness === "codex") {
    answer = await read(`${dir}/answer.md`, 60_000);
    problem = (await shell(sandbox, `(grep -hoE '"message":"[^"]{1,300}' ${dir}/events.jsonl | tail -1 | cut -c12-; tail -n 3 ${dir}/errors.log) 2>/dev/null | tail -c 500`)).out;
  } else {
    ({ answer, problem } = readClaude(await read(`${dir}/result.json`, 200_000)));
    if (!problem) problem = await read(`${dir}/errors.log`, 500);
  }
  answer = redact(answer, secrets);
  problem = redact(problem, secrets).slice(0, 500);
  const seconds = Number((await shell(sandbox, `echo $(( $(date +%s) - $(cat ${dir}/began) ))`)).out) || 0;
  await shell(sandbox, `rm -rf ${dir}`);

  if (stopped) return { note: `Stopped after ${took(seconds)}.`, text: null };
  if (code === "124" || code === "137" || state === "running") return { note: `Stopped at the ${LIMITS.jobSeconds / 60}-minute limit.`, text: answer ? clip(answer) : null };
  if (state === "lost") return { note: "My sandbox restarted partway, so the job was lost. Tag me again.", text: null };
  if (code !== "0" || !answer) return { note: `I couldn't finish (exit ${code || "unknown"}).${problem ? `\n\n\`\`\`\n${problem}\n\`\`\`` : ""}`, text: null };
  // No "Done" line: the answer is the news, and settle removes the status line.
  return { note: null, text: clip(answer) };
}

/** Posts the answer, if any. With no note the status line goes away; otherwise it shows the note. */
export async function settle(input: Job, status: string, text: string | null, answer: string | null) {
  const agent = agentOf(input);
  if (answer) await me(agent).reply(input.id, { id: `${agent.key}-result-${input.id}`, text: answer, labels: { [label(agent)]: "result" } });
  if (text === null && answer) {
    await me(agent).delete(status);
    return;
  }
  text ??= "Finished.";
  await me(agent).edit(status, text);
  await me(agent).label(status, { set: { [label(agent)]: "finished" } });
}

export async function shutDown(input: Job) {
  const sandbox = await Sandbox.get({ name: agentOf(input).sandbox }).catch(() => null);
  if (!sandbox || sandbox.status !== "running") return;
  // Takes the owner's sign-ins back off the sandbox while it rests.
  await sandbox.update({ networkPolicy: await network(agentOf(input)) }).catch(() => {});
  await sandbox.stop();
}
