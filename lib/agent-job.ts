import { type NetworkPolicyRule, Sandbox } from "@vercel/sandbox";
import { getVercelOidcToken } from "@vercel/oidc";
import { getWorkflowMetadata } from "workflow";
import { type Access, accessRules, type Allowed, mayAccess, PUSH_BRANCH } from "@/lib/access";
import { PUSH_BRANCH_SCRIPT } from "@/lib/push-branch";
import { hub } from "@/lib/board";
import { signTicket } from "@/lib/broker";
import { canonicalRepo, githubToken, hasApp } from "@/lib/github-auth";
import { type Agent, AGENTS, chooseModel, clip, CODEX_CONFIG, label, type Line, LIMITS, prompt, readClaude, readEnv, redact, renewalDue, secretsIn, slug, stopRequested, took, viaGateway } from "@/lib/agents";
import type { Grant } from "@/lib/approval";
import { agentOf as resultOf, approvalLink } from "@/lib/approvals";
import { type Attached, collectCommand, intakeActor, postWithFiles, readCollected, ready, servable } from "@/lib/attach";
import { fromIntake, intakeProfile, intakeReport, reportDelivery, reportHook } from "@/lib/intake";
import { claimTask, claimToken, closing, keepTask, type Kept, LEASE_SECONDS, ownTask, type Proof } from "@/lib/tasks";
import { memoryBlock, memoryConfig, memoryLines, pageBody, pickNotes, projectOf, readNotes, recallQueries, summaryTitle, writtenIds, writtenQuery } from "@/lib/memory";
import { notion } from "@/lib/notion";
import { send } from "@/lib/wake";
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

/** What a job's GitHub token may do: read only, or write on the approved repository. Minted here, never inside the sandbox. */
function githubNeed(grant: Grant | undefined) {
  return grant?.repo ? { repos: [grant.repo], ...(grant.repoId ? { repoIds: [grant.repoId] } : {}), write: grant.level } : {};
}

/** The owner's Vercel token, for agents allowed it. It stays outside the sandbox. */
function vercelToken(agent: Agent) {
  return mayAccess(agent.key, process.env) ? process.env.AGENT_VERCEL_TOKEN?.replace(/\s+/g, "") || undefined : undefined;
}

/**
 * The job's logins and its grant held to the repository the owner approved. A write token is limited to that
 * repository's id, and what its name resolves to now must be that same id: after a rename, transfer or name reuse the job
 * gets no write access to anything. Throws, with the reason, when that can't be shown.
 */
async function accessFor(agent: Agent, grant?: Grant): Promise<{ access: Access; grant: Grant | undefined }> {
  const github = await githubToken(githubNeed(grant));
  const access = { github, vercel: vercelToken(agent) };
  if (!grant?.repo) return { access, grant };
  if (!grant.repoId) throw new Error("The approval has no repository id, so it can't be used. Ask for approval again.");
  if (!github) return { access, grant };
  const found = await canonicalRepo(grant.repo, github);
  if (!found || found.id !== grant.repoId) throw new Error(`${grant.repo} is no longer the repository that was approved (renamed, moved or reused), so the approval was not used. Ask for approval again.`);
  return { access, grant: { ...grant, repo: found.name } };
}

/** The repository's default branch, which an approved job may never change. Undefined if it can't be read. */
async function mainBranch(token: string, repo: string): Promise<string | undefined> {
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
    const main = response.ok ? (await response.json()).default_branch : null;
    return typeof main === "string" && main ? main : undefined;
  } catch {
    return undefined;
  }
}

/** How long a job's broker ticket lasts after it began: the job's own limit and one minute, a deadline for writes that holds whatever the board or the run says, which is also what lets a renewal rebuild the same ticket. The ticket also ends with the job (see lib/job-live.ts). */
const TICKET_SECONDS = LIMITS.jobSeconds + 60;

/** The site's broker address, which the firewall opens for one job's ticket. Undefined if the site has none set up. */
function brokerHost(): string | undefined {
  const url = process.env.BROKER_URL?.trim() || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "");
  try {
    return url ? new URL(url).host : undefined;
  } catch {
    return undefined;
  }
}

/** The address a job's push tool sends ref changes to. The ticket isn't in it: the firewall adds it as a header. */
function brokerUrl(allow: Allowed | undefined): string {
  const broker = allow?.branches?.broker;
  return broker ? `https://${broker.host}/api/broker` : "";
}

/**
 * An approved job's grant, deciding how it may send code. Only production may use raw `git push`, which can land on any
 * branch. A `changes` job sends commits through the API, and moves branches through the site's broker, which allows
 * branches other than main and never tags. Without a repository, a credential, or the broker's setup, it can't send code.
 */
async function allowed(input: Job, status: string, token: string | undefined, grant: Grant | undefined, began: number): Promise<Allowed | undefined> {
  if (!grant) return undefined;
  if (!grant.repo || !token) return { ...grant, push: false };
  if (grant.level === "production") return { ...grant, push: true };
  const main = await mainBranch(token, grant.repo);
  const secret = process.env.BROKER_SECRET?.trim();
  const host = brokerHost();
  if (!main || !secret || !host) return { ...grant, push: false };
  if (!grant.repoId) return { ...grant, push: false };
  const ticket = signTicket({ repo: grant.repo, repoId: grant.repoId, agent: input.agent, thread: input.thread, job: input.id, status, run: getWorkflowMetadata().workflowRunId, exp: began + TICKET_SECONDS }, secret);
  return { ...grant, push: false, branches: { main, broker: { host, ticket, bypass: process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim() || undefined } } };
}

/**
 * The firewall rules, which always hold GitHub to reading unless a job was approved. The model and Vercel
 * sign-ins live only here, on Vercel's side, never inside the sandbox. `gateway` opens AI Gateway, with the site's own
 * Vercel identity, for a Claude or Codex job on a `provider/model` id; it closes again when the sandbox rests.
 */
async function network(agent: Agent, access: Access = {}, grant?: Allowed, gateway = false) {
  const allow: Record<string, NetworkPolicyRule[]> = {};
  for (const each of agent.hosts) allow[each] = [];
  Object.assign(allow, accessRules(access, grant));
  const bearer = (token: string) => [{ transform: [{ headers: { authorization: `Bearer ${token}` } }] }];
  if (agent.key === "claude") allow["api.anthropic.com"] = bearer(claudeToken());
  if (agent.gateway || gateway) allow[GATEWAY] = bearer(await gatewayToken());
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

/**
 * Claims the job's own task: only when its asked message is the thread's root and intake made it a task. Replies and
 * later tags never claim. Null when there is none to claim; the job runs the same. The token is derived from
 * the job, so a replay of this step gets the claim the board already made rather than losing its proof.
 */
export async function claim(input: Job): Promise<Proof | null> {
  const agent = agentOf(input);
  const root = await me(agent).thread(input.thread).then((read) => read.message).catch(() => undefined);
  if (!ownTask(root, input.id, intakeProfile(process.env.INTAKE_PROFILE, siteProfile()))) return null;
  const token = claimToken(process.env.BROKER_SECRET?.trim(), agent.key, input.thread, input.id);
  return claimTask((signal) => me(agent).tasks.claim(input.thread, { lease: LEASE_SECONDS, token, signal }));
}

/** Keeps the job's claim from lapsing while it runs; says when the lease now ends, or that the claim is over. */
export async function renew(input: Job, proof: Proof): Promise<Kept> {
  return keepTask(me(agentOf(input)).tasks.held(input.thread, proof));
}

export async function note(input: Job, status: string, text: string) {
  await me(agentOf(input)).edit(status, text);
}

export async function stopping(input: Job): Promise<boolean> {
  return stopRequested(await lines(agentOf(input), input.thread), input.id, readEnv(process.env), siteProfile());
}

function command(agent: Agent, dir: string, work: string, model: string): string {
  const limit = `timeout --kill-after=15 ${LIMITS.jobSeconds}`;
  // `chooseModel` allows only letters, digits and `._:/-` (and Claude's `[1m]`), so quoting is enough here.
  // A job on AI Gateway gets its model through ANTHROPIC_MODEL below, or Codex's gateway provider.
  const gateway = viaGateway(agent, model);
  const pick = model && !(gateway && agent.harness === "claude-code") ? ` ${agent.harness === "codex" ? "-m" : "--model"} '${model}'` : "";
  if (agent.key === "codex") {
    // On AI Gateway, Codex uses Gateway's Codex endpoint for this run only, with a placeholder key the firewall replaces.
    const provider = gateway
      ? ` -c model_provider=vercel -c 'model_providers.vercel={name="Vercel AI Gateway",base_url="https://${GATEWAY}/codex/v1",env_key="AI_GATEWAY_API_KEY",wire_api="responses"}'`
      : "";
    return `${gateway ? "AI_GATEWAY_API_KEY=placeholder-the-firewall-adds-the-real-one " : ""}setpriv --ambient-caps=-all --inh-caps=-all ${limit} codex exec --ephemeral --skip-git-repo-check --json${provider}${pick} -C ${work} -o ${dir}/answer.md - < ${dir}/prompt.md > ${dir}/events.jsonl 2> ${dir}/errors.log`;
  }
  // No sign-in inside: the firewall adds it on the way out. The sandbox is the boundary, so the agent
  // may run commands without asking.
  const quiet = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1";
  const signIn =
    !gateway
      ? `CLAUDE_CODE_OAUTH_TOKEN=${PLACEHOLDER}`
      : `ANTHROPIC_BASE_URL=https://${GATEWAY}/claude-code ANTHROPIC_API_KEY= ANTHROPIC_AUTH_TOKEN=placeholder-the-firewall-adds-the-real-one ANTHROPIC_MODEL=${model} ANTHROPIC_DEFAULT_HAIKU_MODEL=${model} ANTHROPIC_SMALL_FAST_MODEL=${model}`;
  return `export ${signIn} ${quiet}
${limit} claude -p --output-format json --permission-mode bypassPermissions${pick} < ${dir}/prompt.md > ${dir}/result.json 2> ${dir}/errors.log`;
}

/** The job's project, from a `Project:` line in the message that asked or the thread's first message. */
async function projectFor(input: Job): Promise<string | null> {
  const thread = await lines(agentOf(input), input.thread);
  return projectOf([thread.find((line) => line.id === input.id)?.text, thread[0]?.text]);
}

/**
 * Reads the job's notes from the Agent memory database, here on Vercel's side. Null when memory is off; empty notes
 * when the job names no project or none are kept. Throws if Notion can't be read.
 */
export async function recall(input: Job): Promise<{ notes: string } | null> {
  const config = memoryConfig(process.env);
  if (!config) return null;
  const project = await projectFor(input);
  if (!project) return { notes: "" };
  const found = await Promise.all(recallQueries(project).map((query) => notion(config, `/data_sources/${config.source}/query`, query)));
  return { notes: memoryBlock(project, pickNotes(found.flatMap((each) => readNotes(each.results)))) };
}

/**
 * Writes one summary page for a finished job, and one unconfirmed fact page per `MEMORY:` line. A retry skips the
 * pages already written. The answer arrives already cleared of sign-ins by `collect`.
 */
export async function remember(input: Job, answer: string): Promise<void> {
  const config = memoryConfig(process.env);
  if (!config) return;
  const jobId = `${input.agent}:${input.id}`;
  const project = await projectFor(input);
  const done = writtenIds((await notion(config, `/data_sources/${config.source}/query`, writtenQuery(jobId))).results);
  const pages = [
    { id: jobId, kind: "job summary" as const, title: summaryTitle(answer), text: answer },
    ...memoryLines(answer).map((fact, at) => ({ id: `${jobId}:fact:${at + 1}`, kind: "fact" as const, title: fact, text: "" })),
  ];
  for (const page of pages) {
    if (done.has(page.id)) continue;
    await notion(config, "/pages", pageBody({ source: config.source, title: page.title, kind: page.kind, jobId: page.id, agent: input.agent, project, text: page.text }));
  }
}

export async function launch(input: Job, status: string, began: number, memory: { notes: string } | null = null): Promise<{ ok: true; model: string } | { ok: false; reason: string }> {
  const agent = agentOf(input);
  const env = readEnv(process.env);
  const thread = await lines(agent, input.thread);
  const { model, problem } = chooseModel(agent, thread.find((line) => line.id === input.id)?.text ?? "", process.env);
  if (problem) return { ok: false, reason: problem };
  const gateway = viaGateway(agent, model);
  if (gateway && !(await gatewayToken())) return { ok: false, reason: "The site has no Vercel identity to reach AI Gateway with, so I can't start." };
  if (agent.key === "claude" && !gateway) {
    const token = claudeToken();
    if (!token) return { ok: false, reason: "I don't have a Claude sign-in on the site yet, so I can't start." };
    if (!/^sk-ant-oat01-[\w-]{40,}$/.test(token)) return { ok: false, reason: "My Claude sign-in on the site doesn't look right: it should start with sk-ant-oat01- and be one unbroken line. Add it again, then tag me." };
  }
  const sandbox = await open(agent);
  const dir = folder(input);
  const work = `${HOME}/work/${slug(input.thread)}`;

  // A retried step must not start the job twice.
  if ((await shell(sandbox, `test -e ${dir}/boot && echo started`)).out === "started") return { ok: true, model };

  // Brings the firewall and timeout up to date, including a sign-in replaced since the last job.
  let bound: Awaited<ReturnType<typeof accessFor>>;
  try {
    bound = await accessFor(agent, input.grant);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "I couldn't set up GitHub access, so I can't start." };
  }
  const access = bound.access;
  const grant = await allowed(input, status, access.github, bound.grant, began);
  await sandbox.update({ networkPolicy: await network(agent, access, grant, gateway), timeout: LIMITS.idleSeconds * 1000 });
  await keepUp(sandbox);
  if (agent.key === "codex" && !gateway) {
    const signedIn = await shell(sandbox, "codex login status");
    if (signedIn.code !== 0) return { ok: false, reason: "I'm not signed in to ChatGPT in my sandbox, so I can't start. Sign in there once, then tag me again." };
  }

  // GitHub sign-ins the owner once made inside this sandbox are removed: a job may only use what the firewall adds.
  await shell(sandbox, `rm -f ~/.config/gh/hosts.yml ~/.git-credentials; git config --global --get-regexp '^credential\\.' | cut -d' ' -f1 | sort -u | xargs -r -n1 git config --global --unset-all; true`);

  const text = prompt({ agent, channel: input.channel, thread, asked: input.id, actors: await me(agent).actors(), env, access, grant, memory: memory ?? undefined });
  const run = `#!/bin/bash
cat /proc/sys/kernel/random/boot_id > ${dir}/boot
echo $$ > ${dir}/pid
cd ${work} || exit 1
${access.github ? "export GH_TOKEN=placeholder-the-firewall-adds-the-real-one" : ""}
${brokerUrl(grant) ? `export PUSH_BRANCH_BROKER=${brokerUrl(grant)}` : ""}
${command(agent, dir, work, model)}
echo $? > ${dir}/exit.part && mv ${dir}/exit.part ${dir}/exit
`;
  await shell(sandbox, `rm -rf ${work}/out && mkdir -p ${dir} ${work}/out ${HOME}/.codex ${HOME}/bin && chmod 700 ${HOME}/jobs ${HOME}/.codex && echo ${Math.floor(Date.now() / 1000)} > ${dir}/began${gateway ? ` && touch ${dir}/gateway` : ""}`);
  await sandbox.writeFiles([
    ...(agent.key === "codex" ? [{ path: `${HOME}/.codex/config.toml`, content: Buffer.from(CODEX_CONFIG) }] : []),
    ...(grant?.branches?.broker ? [{ path: PUSH_BRANCH, content: Buffer.from(PUSH_BRANCH_SCRIPT), mode: 0o755 }] : []),
    { path: `${dir}/prompt.md`, content: Buffer.from(text) },
    { path: `${dir}/run.sh`, content: Buffer.from(run), mode: 0o700 },
  ]);
  await sandbox.runCommand({ cmd: "bash", args: [`${dir}/run.sh`], detached: true });
  return { ok: true, model };
}

/** `running`, `done`, or `lost` when the VM restarted under it. */
export async function check(input: Job, status: string, began: number): Promise<string> {
  const dir = folder(input);
  const agent = agentOf(input);
  const sandbox = await open(agent);
  // The site's Vercel identity, for a job on AI Gateway, and a GitHub App token last about an hour, so a long job
  // renews them every few minutes. A Claude or Codex job is on AI Gateway when its folder says so.
  const due = agent.gateway || hasApp(process.env) ? renewalDue(dir) : `[ -e ${dir}/gateway ] && { ${renewalDue(dir)}; }; true`;
  if ((await shell(sandbox, due)).out === "due") {
    const gateway = Boolean(agent.gateway) || (await shell(sandbox, `test -e ${dir}/gateway && echo yes`)).out === "yes";
    // If the approved repository can't be shown to be the same any more, nothing is renewed and the tokens run out.
    await accessFor(agent, input.grant)
      .then(async ({ access, grant }) => sandbox.update({ networkPolicy: await network(agent, access, await allowed(input, status, access.github, grant, began), gateway) }))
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

/** How long collecting and uploading a job's files may take in all, so they can never hold up the answer. */
const ATTACH_SECONDS = 90;

/**
 * The files this job wrote under the thread's out/ folder (emptied when the job started), read safely, cleared of
 * sign-ins and uploaded to the board. Runs while the sandbox is up. Never throws, and never takes longer than
 * ATTACH_SECONDS: a failure or a stall gives fewer files, and the answer goes out regardless.
 */
async function attach(input: Job, sandbox: Sandbox, secrets: string[]): Promise<Attached> {
  const attached: Attached = { files: [], skipped: [] };
  let open = true;
  const work = (async () => {
    const run = await sandbox.runCommand({ cmd: "bash", args: ["-c", collectCommand(`${HOME}/work/${slug(input.thread)}/out`)], timeoutMs: 45_000 });
    const { take, skipped } = ready(readCollected(await run.stdout()), secrets);
    attached.skipped.push(...skipped);
    for (const file of take) {
      if (!open) return;
      try {
        const posted = await me(agentOf(input)).upload({ data: new Uint8Array(file.data), name: file.name, type: "text/plain" });
        if (open) attached.files.push({ id: posted.id, name: file.name, bytes: file.bytes, sha256: file.sha256 });
      } catch {
        attached.skipped.push({ name: file.name, reason: "couldn't be uploaded" });
      }
    }
  })().catch((error) => console.error("Job files couldn't be collected:", error instanceof Error ? error.message : "unknown error"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), ATTACH_SECONDS * 1000);
  });
  const timedOut = await Promise.race([work.then(() => false), late]);
  clearTimeout(timer);
  open = false;
  if (timedOut) attached.skipped.push({ name: "(more files)", reason: "ran out of time" });
  return { files: [...attached.files], skipped: [...attached.skipped] };
}

export async function collect(input: Job, state: string, stopped: boolean): Promise<{ note: string | null; text: string | null; full?: string; attached?: Attached }> {
  const agent = agentOf(input);
  const dir = folder(input);
  const sandbox = await open(agent);
  if (state === "running") await halt(input);
  const read = async (path: string, bytes: number) => (await shell(sandbox, `head -c ${bytes} ${path} 2>/dev/null`)).out;
  // Read here and used here: sign-in values never leave this step.
  const signIns = [...(agent.key === "codex" ? secretsIn(await read(`${HOME}/.codex/auth.json`, 40_000)) : [claudeToken()]), await gatewayToken()];
  const secrets = [...signIns, vercelToken(agent) ?? ""];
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
  const attached = await attach(input, sandbox, secrets);
  await shell(sandbox, `rm -rf ${dir}`);

  if (stopped) return { note: `Stopped after ${took(seconds)}.`, text: null, attached };
  if (code === "124" || code === "137" || state === "running") return { note: `Stopped at the ${LIMITS.jobSeconds / 60}-minute limit.`, ...shown(answer), attached };
  if (state === "lost") return { note: "My sandbox restarted partway, so the job was lost. Tag me again.", text: null, attached };
  if (code !== "0" || !answer) return { note: `I couldn't finish (exit ${code || "unknown"}).${problem ? `\n\n\`\`\`\n${problem}\n\`\`\`` : ""}`, text: null, attached };
  // No "Done" line: the answer is the news, and settle removes the status line.
  return { note: null, ...shown(answer), attached };
}

/** The board's copy of an answer, and the whole answer too when the board's is cut short, for the report hook. */
function shown(answer: string): { text: string | null; full?: string } {
  if (!answer) return { text: null };
  const text = clip(answer);
  return text === answer ? { text } : { text, full: answer };
}

/**
 * Posts the answer, if any, with the job's files attached. With no note the status line goes away; otherwise it shows
 * the note. The task is settled last, once, whichever way this goes: a result that can't be posted fails it with that
 * as the reason; a status line that can't be cleared doesn't, since the result is out. The error still surfaces.
 */
export async function settle(input: Job, status: string, text: string | null, answer: string | null, proof: Proof | null = null, attached?: Attached): Promise<string | null> {
  const agent = agentOf(input);
  const ids = attached?.files.map((file) => file.id) ?? [];
  // With files but no answer, a short reply still carries the files.
  const body = answer ?? (ids.length ? "Files from this job are attached." : null);
  const result = { id: `${agent.key}-result-${input.id}`, text: body ?? "", labels: { [label(agent)]: "result" } };
  return closing(
    async () => {
      if (!body) return null;
      // The board may refuse the attachments; the answer text must still go out.
      const posted = await postWithFiles((attachments) => me(agent).reply(input.id, { ...result, ...(attachments ? { attachments } : {}) }), ids, Boolean(answer)).catch((error) => {
        // Files alone are not worth failing the job over.
        if (answer) throw error;
        return null;
      });
      return posted?.id ?? null;
    },
    async () => {
      if (text === null && body) return void (await me(agent).delete(status));
      await me(agent).edit(status, text ?? "Finished.");
      await me(agent).label(status, { set: { [label(agent)]: "finished" } });
    },
    proof ? me(agent).tasks.held(input.thread, proof) : null,
    text,
    answer,
  );
}

/** The files that really are on the posted answer, and only when the files route will serve them (a thread intake started). The rest stay out of the report. */
async function confirmed(input: Job, answerId: string | null, attached?: Attached): Promise<Attached | undefined> {
  if (!attached) return undefined;
  const none = { files: [], skipped: attached.skipped };
  const profile = intakeProfile(process.env.INTAKE_PROFILE, siteProfile());
  if (!attached.files.length || !answerId || !profile) return none;
  try {
    const { message, replies } = await me(agentOf(input)).thread(input.thread);
    const env = readEnv(process.env);
    const everything = [message, ...replies];
    const files = attached.files.filter((file) => servable(message, everything, file.id, intakeActor(env, profile), (each) => each.id === answerId && resultOf(each, env) !== null));
    return { files, skipped: attached.skipped };
  } catch {
    return none;
  }
}

/**
 * Tells an outside caller, such as the owner's Grok bot, that a job it started has ended, when the report hook is set.
 * Only jobs in a thread intake started, or asked for by an intake post, are reported.
 */
export async function report(input: Job, note: string | null, answer: string | null, answerId: string | null = null, attached?: Attached) {
  const hook = reportHook(process.env.INTAKE_WEBHOOK_URL, process.env.INTAKE_WEBHOOK_SECRET);
  if (!hook) return;
  const thread = await lines(agentOf(input), input.thread);
  const caller = fromIntake(thread[0], thread.find((line) => line.id === input.id));
  if (!caller) return;
  const job = { agent: input.agent, thread: input.thread, channel: input.channel, asked: input.id };
  const body = intakeReport(job, note, answer, new Date(), answerId, approvalLink, await confirmed(input, answerId, attached));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await send(hook, reportDelivery(job), body, caller);
      return;
    } catch (error) {
      if (attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

export async function shutDown(input: Job) {
  const sandbox = await Sandbox.get({ name: agentOf(input).sandbox }).catch(() => null);
  if (!sandbox || sandbox.status !== "running") return;
  // Takes the Vercel token and any approved writes back off while the sandbox rests.
  await sandbox.update({ networkPolicy: await network(agentOf(input)) }).catch(() => {});
  await sandbox.stop();
}
