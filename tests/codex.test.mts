import assert from "node:assert/strict";
import { test } from "node:test";
import { answersSincePerson, clip, type Env, isStop, type Line, prompt, readEnv, redact, secretsIn, shouldRun, slug, stopRequested, took } from "../lib/codex.ts";

const env: Env = { owner: "vercel:user:u_1", project: "prj_1", environment: "production", enabled: true };
const site = "vercel:project:prj_1:production";
const tag = `@[${site}+codex]`;
const ownTag = "@[vercel:user:u_1+codex]";
const line = (id: string, actor: string, text = "hi", label?: string): Line => ({ id, text, createdAt: "", by: { actor }, author: { handle: actor }, labels: label ? { codex: label } : {} });
const asks = (actor: string, text: string, over: Partial<Env> = {}) => shouldRun({ text, by: { actor } }, { ...env, ...over });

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
  assert.ok(!asks("vercel:user:u_1", `${tag} fix it`, { enabled: false }));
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

test("needs the switch, the owner and the project", () => {
  assert.equal(readEnv({ CODEX_RUNNER: "on", RUNNER_OWNER: "vercel:user:u_1", VERCEL_PROJECT_ID: "p", VERCEL_ENV: "production" }).enabled, true);
  assert.equal(readEnv({ RUNNER_OWNER: "vercel:user:u_1", VERCEL_PROJECT_ID: "p" }).enabled, false);
  assert.equal(readEnv({ CODEX_RUNNER: "on", VERCEL_PROJECT_ID: "p" }).enabled, false);
});

test("counts answers since a person posted, and only answers", () => {
  const codex = `${site}+codex`;
  const thread = [line("1", "vercel:user:u_1"), line("2", codex, "", "result"), line("3", codex, "", "finished"), line("4", "vercel:user:u_1+chief-of-staff"), line("5", codex, "", "result")];
  assert.equal(answersSincePerson(thread, env), 2);
  assert.equal(answersSincePerson([...thread, line("6", `${site}+serg`)], env), 0);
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
  const text = prompt({ channel: "general", thread: [line("1", "vercel:user:u_1", `${tag} do x`), line("2", `${site}+codex`, "Starting.", "working")], asked: "1", actors, env });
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
