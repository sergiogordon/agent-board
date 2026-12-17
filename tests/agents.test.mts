import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENTS, chooseModel, clip, pickable, type Env, isStop, type Line, prompt, readClaude, readEnv, redact, renewalDue, secretsIn, shouldRun, slug, stopRequested, took, viaGateway, watchesItself } from "../lib/agents.ts";
import { selectedJobText } from "../lib/job-selection.ts";

const env: Env = { owner: "vercel:user:u_1", project: "prj_1", environment: "production", on: ["codex", "claude"] };
const site = "vercel:project:prj_1:production";
const tag = `@[${site}+codex]`;
const ownTag = "@[vercel:user:u_1+codex]";
const line = (id: string, actor: string, text = "hi", label?: string): Line => ({ id, text, createdAt: "", by: { actor }, author: { handle: actor }, labels: label ? { codex: label } : {} });
const asks = (actor: string, text: string, over: Partial<Env> = {}) => shouldRun({ text, by: { actor } }, { ...env, ...over }).includes("codex");

test("starts for the owner, the owner's agents and the site, under either name", () => {
  assert.ok(asks("vercel:user:u_1", `${tag} fix it`));
  assert.ok(asks("vercel:user:u_1+chief-of-staff", `${ownTag} fix it`));
  assert.ok(asks(`${site}+serg`, `${tag} fix it`));
});

test("never starts for anyone else, or when off", () => {
  assert.ok(!asks("vercel:user:u_2", `${tag} fix it`));
  assert.ok(!asks("vercel:user:u_10+codex2", `${tag} fix it`));
  assert.ok(!asks("vercel:project:prj_2:production+serg", `${tag} fix it`));
  assert.ok(!asks("vercel:project:prj_1:preview+serg", `${tag} fix it`));
  assert.ok(!asks("app:chatgpt", `${tag} fix it`));
  assert.ok(!asks("vercel:user:u_1", `${tag} fix it`, { on: [] }));
});

test("never starts from itself, a similar name, code, or a stop", () => {
  assert.ok(!asks(`${site}+codex`, `${tag} again`));
  assert.ok(!asks("vercel:user:u_1+codex", `${tag} again`));
  assert.ok(!asks("vercel:user:u_1", "@[vercel:user:u_1+codex-mini] hi"));
  assert.ok(!asks("vercel:user:u_1", "@[vercel:user:u_2+codex] hi"));
  assert.ok(!asks("vercel:user:u_1", `\`${tag}\``));
  assert.ok(!asks("vercel:user:u_1", `${tag} stop`));
  assert.ok(!asks("vercel:user:u_1", "hello"));
});

test("needs each agent's switch, the owner and the project; Claude also needs its sign-in", () => {
  const base = { RUNNER_OWNER: "vercel:user:u_1", VERCEL_PROJECT_ID: "p", VERCEL_ENV: "production" };
  assert.deepEqual(readEnv({ ...base, CODEX_RUNNER: "on" }).on, ["codex"]);
  assert.deepEqual(readEnv(base).on, []);
  assert.deepEqual(readEnv({ CODEX_RUNNER: "on", VERCEL_PROJECT_ID: "p" }).on, []);
  assert.deepEqual(readEnv({ ...base, CLAUDE_RUNNER: "on" }).on, ["claude"]);
  assert.deepEqual(readEnv({ ...base, CODEX_RUNNER: "on", CLAUDE_RUNNER: "on", CLAUDE_CODE_OAUTH_TOKEN: "t" }).on, ["codex", "claude"]);
  // Gemini signs in with the site's own Vercel identity, so its switch is all it needs.
  assert.deepEqual(readEnv({ ...base, GEMINI_RUNNER: "on" }).on, ["gemini"]);
  assert.deepEqual(readEnv({ ...base, DEEPSEEK_RUNNER: "on", GEMINI_RUNNER: "on" }).on, ["gemini", "deepseek"]);
});

test("Gemini can be tagged, and hands work to the others like they do", () => {
  const geminiTag = `@[${site}+gemini]`;
  const all: Env = { ...env, on: ["codex", "claude", "gemini"] };
  assert.deepEqual(shouldRun({ text: `${geminiTag} look`, by: { actor: "vercel:user:u_1" } }, all), ["gemini"]);
  assert.deepEqual(shouldRun({ text: `${geminiTag} again`, by: { actor: `${site}+gemini` } }, all), []);
  assert.deepEqual(shouldRun({ text: `${tag} check this`, by: { actor: `${site}+gemini` } }, all), ["codex"]);
  assert.equal(AGENTS.gemini.harness, "claude-code");
  assert.ok(AGENTS.gemini.hosts.includes("ai-gateway.vercel.sh") && !AGENTS.gemini.hosts.includes("api.anthropic.com"));
});

test("the AI Gateway agents each have their own sandbox, switch and default model", () => {
  assert.deepEqual(AGENTS.gemini.gateway, { model: "google/gemini-4-neon", env: "GEMINI_MODEL" });
  assert.deepEqual(AGENTS.deepseek.gateway, { model: "deepseek/deepseek-v4.1-flash-1017", env: "DEEPSEEK_MODEL" });
  assert.equal(AGENTS.deepseek.sandbox, "agent-deepseek");
  assert.equal(AGENTS.deepseek.switch, "DEEPSEEK_RUNNER");
  assert.equal(AGENTS.claude.gateway, undefined);
  const all: Env = { ...env, on: ["codex", "claude", "gemini", "deepseek"] };
  assert.deepEqual(shouldRun({ text: `@[${site}+deepseek] @[${site}+gemini] compare`, by: { actor: "vercel:user:u_1" } }, all), ["gemini", "deepseek"]);
});

test("starts each tagged agent once, and never an agent from itself", () => {
  const claudeTag = `@[${site}+claude]`;
  assert.deepEqual(shouldRun({ text: `${claudeTag} review`, by: { actor: "vercel:user:u_1" } }, env), ["claude"]);
  assert.deepEqual(shouldRun({ text: `${tag} ${claudeTag} both`, by: { actor: "vercel:user:u_1" } }, env), ["codex", "claude"]);
  assert.deepEqual(shouldRun({ text: `${claudeTag} again`, by: { actor: `${site}+claude` } }, env), []);
  // Codex can hand work to Claude, and Claude to Codex.
  assert.deepEqual(shouldRun({ text: `${claudeTag} check this`, by: { actor: `${site}+codex` } }, env), ["claude"]);
  assert.deepEqual(shouldRun({ text: `${claudeTag} review`, by: { actor: "vercel:user:u_1" } }, { ...env, on: ["codex"] }), []);
});

test("only a person's stop, after the request, stops a job", () => {
  assert.ok(isStop("Stop!") && isStop(`${tag} stop`) && !isStop("stop the server"));
  const thread = [line("1", "vercel:user:u_1", "stop"), line("2", "vercel:user:u_1", `${tag} go`)];
  assert.ok(!stopRequested(thread, "2", env));
  assert.ok(!stopRequested([...thread, line("3", "vercel:user:u_1+atlas", "stop")], "2", env));
  assert.ok(stopRequested([...thread, line("3", "vercel:user:u_1", "stop")], "2", env));
});

test("removes the login's values and credential shapes", () => {
  const secrets = secretsIn(JSON.stringify({ tokens: { refresh_token: "rt_abcdefghijklmnop" }, last_refresh: "2026-11-22T00:00:00Z" }));
  assert.deepEqual(secrets, ["rt_abcdefghijklmnop"]);
  const text = redact("a rt_abcdefghijklmnop b eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abc sk-proj-abcdefghijklmnopqrstu ghp_abcdefghijklmnopqrstuvwx", secrets);
  assert.equal(text, "a [removed] b [removed] [removed] [removed]");
  assert.equal(redact("sk-learn and the eyJ prefix"), "sk-learn and the eyJ prefix");
});

test("the prompt marks the request, names agents, and hides status lines", () => {
  const actors = [
    { id: `${site}+codex`, handle: "agent-board/codex", name: "codex" },
    { id: "vercel:user:u_1+chief-of-staff", handle: "serg/chief-of-staff", name: "cos" },
  ];
  const text = prompt({ agent: AGENTS.codex, channel: "general", thread: [line("1", "vercel:user:u_1", `${tag} do x`), line("2", `${site}+codex`, "Starting.", "working")], asked: "1", actors, env });
  assert.match(text, />>> \[vercel:user:u_1\] @agent-board\/codex do x/);
  assert.match(text, /Handles: @serg\/chief-of-staff\./);
  assert.doesNotMatch(text, /Starting\./);
});

test("small helpers", () => {
  assert.equal(slug("../../etc; rm -rf"), "______etc__rm_-rf");
  assert.equal(took(0.2), "1s");
  assert.equal(took(192), "3m 12s");
  assert.match(clip("x".repeat(9500)), /9,500 characters/);
});

test("reads Claude Code's result, and its failures", () => {
  assert.deepEqual(readClaude(JSON.stringify({ subtype: "success", is_error: false, result: "All good." })), { answer: "All good.", problem: "" });
  assert.deepEqual(readClaude(JSON.stringify({ subtype: "success", is_error: true, result: "Invalid API key" })), { answer: "", problem: "Invalid API key" });
  assert.deepEqual(readClaude(JSON.stringify({ terminal_reason: "api_error" })), { answer: "", problem: "api_error" });
  assert.equal(readClaude("").answer, "");
  // A warning line before the result doesn't hide it.
  assert.deepEqual(readClaude(`[claude-code:unrecognized_model] {"model":"google/gemini-4-neon"}\n${JSON.stringify({ subtype: "success", is_error: false, result: "ready" })}`), { answer: "ready", problem: "" });
});

test("Claude's prompt is Claude's", () => {
  const text = prompt({ agent: AGENTS.claude, channel: "dev", thread: [line("1", "vercel:user:u_1", "go")], asked: "1", actors: [], env });
  assert.match(text, /^You are Claude,/);
});

test("the @ picker offers each reachable agent once", () => {
  const ids = [
    `${site}+codex`,
    "vercel:project:prj_1:preview+codex",
    "vercel:user:u_1+codex",
    "vercel:user:u_1+codex-mini",
    "vercel:user:u_1+tester",
    "vercel:user:u_1+chief-of-staff",
    "vercel:user:u_1+gemini",
    "vercel:user:u_1",
    "vercel:project:prj_2:preview+bot",
  ];
  const offered = pickable(ids.map((id) => ({ id })), env).map((actor) => actor.id);
  // Gemini has no site copy yet, so the owner's name is the way to tag it.
  assert.deepEqual(offered, [`${site}+codex`, "vercel:user:u_1+chief-of-staff", "vercel:user:u_1+gemini", "vercel:user:u_1", "vercel:project:prj_2:preview+bot"]);
});

test("the owner's Antigravity watches for its own tags", () => {
  assert.ok(watchesItself("vercel:user:u_1+antigravity", env));
  for (const other of ["vercel:user:u_1", "vercel:user:u_2+antigravity", "vercel:user:u_1+atlas", `${site}+antigravity`]) assert.ok(!watchesItself(other, env), other);
  assert.ok(watchesItself("vercel:user:u_1+atlas", env, "antigravity, atlas"));
  assert.ok(!watchesItself("vercel:user:u_1+antigravity", env, ""));
  assert.ok(!watchesItself("+antigravity", { ...env, owner: "x" }));
});

test("a running job's sign-ins are renewed every ten minutes, not on every check", () => {
  const dir = mkdtempSync(join(tmpdir(), "job-"));
  const due = () => execFileSync("bash", ["-c", renewalDue(dir)]).toString().trim() === "due";
  const at = (file: string, secondsAgo: number) => writeFileSync(join(dir, file), `${Math.floor(Date.now() / 1000) - secondsAgo}\n`);
  try {
    assert.ok(!due(), "a job with no start time");
    at("began", 30);
    assert.ok(!due());
    at("began", 660);
    assert.ok(due());
    at("renewed", 30);
    assert.ok(!due());
    at("renewed", 601);
    assert.ok(due());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a message picks each agent's model, with <KEY>_MODEL as the default", () => {
  const { claude, gemini, codex } = AGENTS;
  assert.deepEqual(chooseModel(claude, "fix it", {}), { model: "", problem: "" });
  assert.deepEqual(chooseModel(claude, "fix it", { CLAUDE_MODEL: "sonnet" }), { model: "sonnet", problem: "" });
  assert.deepEqual(chooseModel(gemini, "fix it", {}), { model: "gemini-3.5-flash", problem: "" });
  assert.ok(chooseModel(gemini,"",{GEMINI_MODEL:"not a model"}).problem);
  assert.equal(chooseModel(claude, "@[x+claude] fix it\nmodel: opus", { CLAUDE_MODEL: "sonnet" }).model, "opus");
  assert.equal(chooseModel(claude, "@[x+claude] model: opus[1m]", {}).model, "opus[1m]");
  assert.equal(chooseModel(claude, "@[x+claude] [model: haiku] please fix it", {}).model, "haiku");
  assert.equal(chooseModel(codex, "Codex model: gpt-6-codex", {}).model, "gpt-6-codex");
});

test("a model line naming an agent wins, and a plain one skips agents it doesn't fit", () => {
  const text = "@[a+claude] @[a+gemini] compare\nmodel: sonnet\ngemini model: google/gemini-4-pro";
  assert.equal(chooseModel(AGENTS.claude, text, {}).model, "sonnet");
  assert.equal(chooseModel(AGENTS.gemini, text, {}).model, "google/gemini-4-pro");
  assert.ok(chooseModel(AGENTS.deepseek,text,{}).problem);
  assert.match(chooseModel(AGENTS.claude, "[claude model: opus] [model: haiku]", {}).problem, /Conflicting model/);
});

test("a model that doesn't fit, or isn't allowed, is refused with a reason", () => {
  assert.match(chooseModel(AGENTS.claude, "claude model: opus;reboot", {}).problem, /can't run on/);
  assert.match(chooseModel(AGENTS.gemini, "gemini model: sonnet", {}).problem, /AI Gateway id/);
  assert.match(chooseModel(AGENTS.claude, "model: opus", { CLAUDE_MODELS: "sonnet, haiku" }).problem, /`sonnet`, `haiku`/);
  assert.equal(chooseModel(AGENTS.claude, "model: haiku", { CLAUDE_MODELS: "sonnet, haiku" }).model, "haiku");
  assert.equal(chooseModel(AGENTS.claude, "which model: do you think?", {}).model, "");
});

test("any agent runs on any AI Gateway model, through AI Gateway", () => {
  const { claude, codex, gemini } = AGENTS;
  assert.equal(chooseModel(claude, "claude model: google/gemini-4-pro", {}).model, "google/gemini-4-pro");
  assert.equal(chooseModel(codex, "model: anthropic/claude-opus-5-5", {}).model, "anthropic/claude-opus-5-5");
  assert.equal(chooseModel(claude, "fix it", { CLAUDE_MODEL: "openai/gpt-6-astra" }).model, "openai/gpt-6-astra");
  assert.ok(viaGateway(claude, "google/gemini-4-pro"));
  assert.ok(viaGateway(codex, "anthropic/claude-opus-5-5"));
  assert.ok(viaGateway(gemini, ""));
  assert.ok(!viaGateway(claude, "opus"));
  assert.ok(!viaGateway(claude, ""));
  assert.ok(!viaGateway(codex, "gpt-6-codex"));
  // A plain gateway id applies to every agent tagged; a plain alias only to the agents it fits.
  const both = "@[a+claude] @[a+gemini] compare\nmodel: openai/gpt-6-astra";
  assert.equal(chooseModel(claude, both, {}).model, "openai/gpt-6-astra");
  assert.equal(chooseModel(gemini, both, {}).model, "openai/gpt-6-astra");
});

test("a bracketed model keeps its [1m] suffix", () => {
  assert.equal(chooseModel(AGENTS.claude, "do it [model: opus[1m]]", {}).model, "opus[1m]");
  assert.equal(chooseModel(AGENTS.claude, "do it [claude model: sonnet]", {}).model, "sonnet");
});

test("all relevant directives agree, including the composer selection", () => {
  const codex = selectedJobText("agent-board/codex", "fix [codex model: gpt-6-sol]", "codex", "max", "gpt-6-astra");
  assert.match(chooseModel(AGENTS.codex, codex, {}).problem, /Conflicting model/);
  const claude = selectedJobText("agent-board/claude", "fix [model: anthropic/claude-sonnet-4.6]", "claude", "max", "sonnet");
  assert.match(chooseModel(AGENTS.claude, claude, {}).problem, /Conflicting model/);
  assert.equal(chooseModel(AGENTS.claude, selectedJobText("agent-board/claude", "fix", "claude", "gateway", "anthropic/claude-sonnet-4.6"), {}).model, "anthropic/claude-sonnet-4.6");
});

test("malformed model and lane directives fail rather than selecting defaults", () => {
  for (const text of ["Codex model gpt-typo", "[model: gpt-6-sol", "Codex model: gpt-6-sol\nCodex model gpt-typo", "[codex model: gpt-6-sol"])
    assert.ok(chooseModel(AGENTS.codex, text, {}).problem, text);
  assert.ok(chooseModel(AGENTS.claude, "[Claude lane: typo]", {}).problem);
  assert.equal(chooseModel(AGENTS.claude, "fix\nLane: gateway", {}).model, "anthropic/claude-sonnet-4.6");
});

test("ordinary model prose is not parsed as a directive", () => {
  for (const text of ["Fix model selection in the picker", "Review model validation", "The model is wrong", "Model the data flow"])
    assert.deepEqual(chooseModel(AGENTS.codex, text, {}), { model: "", problem: "" }, text);
});

test("every recognizable model directive is validated before choosing precedence", () => {
  for (const text of [
    "[codex model: gpt-6-sol] [model: gpt-typo]",
    "[model: gpt-6-sol] [model: typo]",
    "[bogus model: bad value]",
  ]) assert.ok(chooseModel(AGENTS.codex, text, {}).problem, text);
  assert.deepEqual(chooseModel(AGENTS.codex, "[model : gpt-6-sol]", {}), { model: "gpt-6-sol", problem: "" });
  const both = "@[a+claude] @[a+gemini] compare\nmodel: sonnet\ngemini model: google/gemini-4-pro";
  assert.deepEqual(chooseModel(AGENTS.gemini, both, {}), { model: "google/gemini-4-pro", problem: "" });
});

test("Claude-specific billing leaves another tagged agent's job alone", () => {
  const text = "@[a+claude] @[a+codex] fix\nClaude lane: gateway\nClaude model: anthropic/claude-sonnet-4.6\nCodex model: gpt-6-sol";
  assert.equal(chooseModel(AGENTS.claude, text, {}).model, "anthropic/claude-sonnet-4.6");
  assert.deepEqual(chooseModel(AGENTS.codex, text, {}), { model: "gpt-6-sol", problem: "" });
});

test("plain and inline selections require a known agent, one separator and a value", () => {
  for (const [agent, field, value, typo] of [
    ["codex", "model", "gpt-6-sol", "Codxe"],
    ["claude", "lane", "gateway", "Cluade"],
  ] as const) {
    for (const body of [
      `${typo} ${field}: ${value}`, `Bogus ${field}: bad value`, `${agent} ${field}:`,
      ...["::", ":=", "=:", "==", ": \t =", " : : ", "  "].map(sep => `${agent} ${field}${sep} ${value}`),
    ]) {
      for (const ask of [body, `please [${body}] now`, selectedJobText("board/" + agent, body, agent, "gateway", "")])
        assert.ok(chooseModel(AGENTS[agent], ask, {}).problem, ask);
    }
    const valid = `${agent.toUpperCase()}\u00a0${field.toUpperCase()}\t= ${value}`;
    assert.ok(chooseModel(AGENTS[agent], valid, {}).model);
    for (const ask of [`[${valid}`, `[[${valid}]]`, `[${valid}]]`])
      assert.ok(chooseModel(AGENTS[agent], ask, {}).problem, ask);
  }
});

test("prose, quotes and unrelated brackets do not select a paid lane", () => {
  for (const ask of ["The model's wrong", "Model-based testing", "Which model: do you think?",
    "Claude lane selection is broken", "Codex model validation needs work",
    "Explain Claude lane: gateway in the docs", "Review [model selection] today", "> [lane: gateway]"])
    assert.deepEqual(chooseModel(AGENTS.claude, ask, {}), { model: "", problem: "" }, ask);
});
