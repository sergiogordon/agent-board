import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENTS, redact } from "../lib/agents.ts";
import { GEMINI_PLACEHOLDER, GEMINI_RUN_SCRIPT, geminiPaths, routeNote } from "../lib/gemini.ts";

// Real-shaped bodies, as the Gemini API returns them.
const DEPLETED = '{"error":{"code":402,"message":"Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.","status":"RESOURCE_EXHAUSTED"}}';
const QUOTA_DAY = '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaMetric":"generativelanguage.googleapis.com/generate_content_free_tier_requests","quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]},{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"30s"}]}}';
const QUOTA_ID = '{"error":{"code":429,"message":"Quota exceeded for metric","status":"RESOURCE_EXHAUSTED","reason":"quota_exceeded"}}';
const RATE_MIN = '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.QuotaFailure","violations":[{"quotaMetric":"generativelanguage.googleapis.com/generate_content_requests","quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}]}]}}';
const RATE_LIMIT = '{"error":{"code":429,"message":"Too many requests","status":"RESOURCE_EXHAUSTED","reason":"rate_limit_exceeded"}}';
const BARE_429 = '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';
const UNAVAILABLE = '{"error":{"code":503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}';
const INTERNAL = '{"error":{"code":500,"message":"An internal error has occurred.","status":"INTERNAL"}}';
const AUTH_401 = '{"error":{"code":401,"message":"Request had invalid authentication credentials.","status":"UNAUTHENTICATED"}}';
const AUTH_403 = '{"error":{"code":403,"message":"Permission denied: consumer suspended.","status":"PERMISSION_DENIED"}}';
const PRECOND = '{"error":{"code":400,"message":"User location is not supported for the API use without billing enabled.","status":"FAILED_PRECONDITION"}}';
const BAD_REQUEST = '{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}';

const dir = mkdtempSync(join(tmpdir(), "gemini-run-"));
const scriptPath = join(dir, "gemini-run.cjs");
writeFileSync(scriptPath, GEMINI_RUN_SCRIPT);
const { classify } = createRequire(import.meta.url)(scriptPath) as { classify: (text: string) => string };

test("a failed API call is classified: switch for money, quota and sign-in; retry for rate limits and outages", () => {
  for (const body of [DEPLETED, QUOTA_DAY, QUOTA_ID, AUTH_401, AUTH_403, PRECOND]) assert.equal(classify(body), "switch", body);
  for (const body of [RATE_MIN, RATE_LIMIT, BARE_429, UNAVAILABLE, INTERNAL]) assert.equal(classify(body), "retry", body);
  assert.equal(classify(BAD_REQUEST), "other");
  assert.equal(classify("something else broke"), "other");
});

test("the CLI's own wrapping of the body is read too: escaped JSON, and the JSON result's error message", () => {
  assert.equal(classify(JSON.stringify({ error: { type: "Error", message: `[API Error: ${DEPLETED}]`, code: 1 } })), "switch");
  assert.equal(classify(`Error: got status: 402 Payment Required. ${JSON.stringify(DEPLETED)}`), "switch");
  assert.equal(classify(`Error when talking to Gemini API ${JSON.stringify(RATE_LIMIT)}`), "retry");
});

test("which lanes run, in order, depends on whether the key is set; the gateway is always last", () => {
  assert.deepEqual(geminiPaths({ GEMINI_API_KEY: "k" }), ["api", "gateway"]);
  assert.deepEqual(geminiPaths({}), ["gateway"]);
  assert.deepEqual(geminiPaths({ GEMINI_API_KEY: "  " }), ["gateway"]);
  // The old subscription variable does nothing now.
  assert.deepEqual(geminiPaths({ GEMINI_OAUTH_CREDS: "{}" }), ["gateway"]);
});

test("the sandbox only ever holds a placeholder for the key, and Gemini can reach Google but no other maker", () => {
  assert.ok(!/AIza/.test(GEMINI_PLACEHOLDER));
  const hosts = AGENTS.gemini.hosts;
  for (const host of ["generativelanguage.googleapis.com", "ai-gateway.vercel.sh"]) assert.ok(hosts.includes(host), host);
  assert.equal(AGENTS.gemini.harness, "gemini-cli");
  assert.ok(!AGENTS.deepseek.hosts.includes("generativelanguage.googleapis.com"));
});

test("the status line says which path ran", () => {
  assert.equal(routeNote(null), null);
  assert.match(routeNote({ ran: "api", attempts: [{ path: "api", result: "ok" }] }) ?? "", /API key/);
  const gw = routeNote({ ran: "gateway", attempts: [{ path: "api", result: "switch" }, { path: "gateway", result: "ok" }] }) ?? "";
  assert.match(gw, /AI Gateway/);
  assert.match(gw, /API key/);
  assert.match(routeNote({ ran: "api", attempts: [{ path: "api", result: "retry" }] }) ?? "", /API key/);
});

test("sign-ins shaped like Google's are removed from text bound for the board", () => {
  assert.equal(redact("token ya29.a0AfH6SMBx-fake-token-value-1234567890 end"), "token [removed] end");
  assert.equal(redact("secret GOCSPX-abcdefghijklmnopqrstuvwxyz12 end"), "secret [removed] end");
  assert.equal(redact("key AIzaSyA-abcdefghijklmnopqrstuvwxyz123456 end"), "key [removed] end");
});

// --- the runner itself, with a fake `gemini` that plays back scripted replies -----------------------------------------

const KEY = "AIzaSyREALKEY-should-never-be-in-the-sandbox-0000";
type Reply = { code?: number; out?: object; err?: string; };

/** A job folder with a fake gemini, a fake gateway, and a prompt; `replies` are played in order, one per gemini call. */
function job(replies: Reply[], paths: string[]) {
  const root = mkdtempSync(join(tmpdir(), "gemini-job-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const jobDir = join(root, "job");
  const work = join(root, "work");
  for (const each of [home, bin, jobDir, work]) mkdirSync(each, { recursive: true });
  writeFileSync(join(jobDir, "prompt.md"), "Do the thing. Never mention keys.");
  writeFileSync(join(root, "replies.json"), JSON.stringify(replies));
  // The fake records what the real one would see: its env, its arguments, its stdin and the login file.
  writeFileSync(
    join(bin, "gemini"),
    `#!/usr/bin/env node
const fs = require("fs");
const root = ${JSON.stringify(root)};
const n = fs.existsSync(root + "/calls.json") ? JSON.parse(fs.readFileSync(root + "/calls.json", "utf8")) : [];
const home = process.env.HOME;
const stdin = fs.readFileSync(0, "utf8");
n.push({ args: process.argv.slice(2), key: process.env.GEMINI_API_KEY ?? null, gca: process.env.GOOGLE_GENAI_USE_GCA ?? null, creds: fs.existsSync(home + "/.gemini/oauth_creds.json"), stdin });
fs.writeFileSync(root + "/calls.json", JSON.stringify(n));
const reply = JSON.parse(fs.readFileSync(root + "/replies.json", "utf8"))[n.length - 1] ?? { code: 1, err: "no more replies" };
if (reply.err) process.stderr.write(reply.err);
if (reply.out) process.stdout.write(JSON.stringify(reply.out));
process.exit(reply.code ?? 0);
`,
    { mode: 0o755 },
  );
  writeFileSync(join(jobDir, "gateway.sh"), `echo gateway >> ${root}/gateway-ran\necho '{"subtype":"success","is_error":false,"result":"from the gateway"}' > ${jobDir}/result.json\n`);
  const run = () =>
    spawnSync("node", [scriptPath, "--dir", jobDir, "--work", work, "--paths", paths.join(",")], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, GEMINI_BACKOFF_MS: "0,0,0", GEMINI_API_KEY: GEMINI_PLACEHOLDER, GOOGLE_API_KEY: "should-be-dropped" } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
  const calls = () => (existsSync(join(root, "calls.json")) ? (JSON.parse(readFileSync(join(root, "calls.json"), "utf8")) as { args: string[]; key: string | null; gca: string | null; creds: boolean; stdin: string }[]) : []);
  const read = (name: string) => readFileSync(join(jobDir, name), "utf8");
  const gateway = () => existsSync(join(root, "gateway-ran"));
  return { run, calls, read, gateway, home, jobDir, root };
}

const ok = (response: string): Reply => ({ out: { session_id: "s", response, stats: {} } });
const fail = (body: string, code = 1): Reply => ({ code, out: { session_id: "s", error: { type: "ApiError", message: body, code: 1 } }, err: `Error when talking to Gemini API ${body}` });

test("with the key set, the API path runs first, headless with JSON output, and the answer is written for the job", () => {
  const j = job([ok("all done")], ["api", "gateway"]);
  const done = j.run();
  assert.equal(done.status, 0);
  const [call] = j.calls();
  assert.equal(j.calls().length, 1);
  assert.ok(call.args.includes("-p") && call.args.includes("-o") && call.args[call.args.indexOf("-o") + 1] === "json");
  assert.equal(call.key, GEMINI_PLACEHOLDER);
  assert.equal(call.gca, null);
  assert.equal(call.creds, false);
  assert.match(call.stdin, /Do the thing/);
  assert.equal(JSON.parse(j.read("result.json")).result, "all done");
  assert.equal(JSON.parse(j.read("route.json")).ran, "api");
  assert.ok(!j.gateway());
});

test("402 credits depleted switches once to the gateway, and the route says so", () => {
  const j = job([fail(DEPLETED)], ["api", "gateway"]);
  assert.equal(j.run().status, 0);
  assert.equal(j.calls().length, 1);
  assert.ok(j.gateway());
  const route = JSON.parse(j.read("route.json"));
  assert.equal(route.ran, "gateway");
  assert.deepEqual(route.attempts.map((a: { path: string; result: string }) => [a.path, a.result]), [["api", "switch"], ["gateway", "ok"]]);
  assert.match(routeNote(route) ?? "", /AI Gateway/);
  assert.equal(JSON.parse(j.read("result.json")).result, "from the gateway");
});

test("a quota 429, 401, 403 and failed_precondition each switch to the gateway once", () => {
  for (const body of [QUOTA_DAY, QUOTA_ID, AUTH_401, AUTH_403, PRECOND]) {
    const j = job([fail(body)], ["api", "gateway"]);
    assert.equal(j.run().status, 0, body);
    assert.equal(j.calls().length, 1, body);
    assert.ok(j.gateway(), body);
  }
});

test("a rate-limit 429 retries with backoff on the same lane and never switches", () => {
  const j = job([fail(RATE_LIMIT), fail(RATE_LIMIT), ok("third time")], ["api", "gateway"]);
  assert.equal(j.run().status, 0);
  assert.equal(j.calls().length, 3);
  assert.ok(j.calls().every((call) => call.key === GEMINI_PLACEHOLDER));
  assert.equal(JSON.parse(j.read("route.json")).ran, "api");
  assert.ok(!j.gateway());
});

test("a 5xx that never clears fails the job on the API lane: no switch, no gateway", () => {
  const j = job([fail(UNAVAILABLE), fail(UNAVAILABLE), fail(UNAVAILABLE), fail(UNAVAILABLE)], ["api", "gateway"]);
  assert.notEqual(j.run().status, 0);
  assert.equal(j.calls().length, 4);
  assert.ok(!j.gateway());
  assert.equal(JSON.parse(j.read("route.json")).ran, null);
});

test("an error that isn't money or quota, such as a bad request, fails the job without switching", () => {
  const j = job([fail(BAD_REQUEST)], ["api", "gateway"]);
  assert.notEqual(j.run().status, 0);
  assert.equal(j.calls().length, 1);
  assert.ok(!j.gateway());
});

test("a missing CLI goes to the gateway", () => {
  const j = job([], ["api", "gateway"]);
  chmodSync(join(j.root, "bin", "gemini"), 0o644);
  assert.equal(j.run().status, 0);
  assert.ok(j.gateway());
});

test("with no key (gateway lane alone) the CLI is never run", () => {
  const j = job([ok("unused")], ["gateway"]);
  assert.equal(j.run().status, 0);
  assert.equal(j.calls().length, 0);
  assert.ok(j.gateway());
});

test("the real key is not in anything the runner writes or prints, and no login file is ever made", () => {
  const j = job([fail(DEPLETED)], ["api", "gateway"]);
  const done = j.run();
  const everything = [done.stdout, done.stderr, ...["result.json", "route.json", "errors.log", "prompt.md"].filter((n) => existsSync(join(j.jobDir, n))).map((n) => j.read(n))].join("\n");
  assert.ok(!everything.includes(KEY));
  assert.ok(!existsSync(join(j.home, ".gemini")));
});

test("no Gemini subscription-login code is left", () => {
  assert.ok(!/oauth_creds|OAUTH_CREDS|oauth-personal/.test(GEMINI_RUN_SCRIPT));
});

test("a structured CLI error keeps its status: a 403 on stdout with empty stderr still switches to the gateway", () => {
  const structured: Reply = { code: 1, out: { session_id: "s", error: { type: "ApiError", message: "The caller does not have permission", code: 403 } } };
  const j = job([structured], ["api", "gateway"]);
  assert.equal(j.run().status, 0);
  assert.equal(j.calls().length, 1);
  assert.ok(j.gateway());
});

test("an explicit quota reason outranks generic rate-limit wording; rate limits and 5xx stay on the API lane", () => {
  const quota = '{"error":{"code":429,"message":"Too many requests","status":"RESOURCE_EXHAUSTED","reason":"quota_exceeded"}}';
  assert.equal(classify(quota), "switch");
  const j = job([fail(quota)], ["api", "gateway"]);
  assert.equal(j.run().status, 0);
  assert.equal(j.calls().length, 1);
  assert.ok(j.gateway());
  const limited: Reply = { code: 1, out: { session_id: "s", error: { message: "Too many requests", code: 429, reason: "rate_limit_exceeded" } } };
  const k = job([limited, ok("later")], ["api", "gateway"]);
  assert.equal(k.run().status, 0);
  assert.equal(k.calls().length, 2);
  assert.ok(!k.gateway());
  const five: Reply = { code: 1, out: { session_id: "s", error: { message: "boom", code: 503 } } };
  const m = job([five, ok("later")], ["api", "gateway"]);
  assert.equal(m.run().status, 0);
  assert.ok(!m.gateway());
});
