/**
 * Gemini's own harness: the real Gemini CLI (`gemini -p`) on an API key, with the AI Gateway path (Claude Code on a
 * gateway model) as the fallback. Dependency-free so tests run it in plain Node; lib/agent-job.ts writes the pieces
 * into the sandbox.
 *
 * `GEMINI_API_KEY` (a Secret) never enters the sandbox: the sandbox holds `GEMINI_PLACEHOLDER` and the firewall adds
 * the real `x-goog-api-key` header for generativelanguage.googleapis.com, like the Claude token.
 *
 * The lanes a job may take are an ordered list (`geminiPaths`), tried in turn; "gateway" is always last. A later lane
 * (say, Antigravity on the worker) is one more name in `GeminiPath`, one more entry in `geminiPaths` and one more
 * branch in the runner's `lane` step.
 */

export const GEMINI_KEY_HOST = "generativelanguage.googleapis.com";
export const GEMINI_HOSTS = [GEMINI_KEY_HOST];
/** What the CLI holds inside its sandbox in place of the API key. */
export const GEMINI_PLACEHOLDER = "placeholder-the-firewall-adds-the-real-key";
/** The CLI version the flags were checked against, installed into the sandbox if it has none. */
export const GEMINI_CLI_VERSION = "0.73.0";

export type GeminiPath = "api" | "gateway";
export type Route = { ran: GeminiPath | null; attempts: { path: GeminiPath; result: string }[] };

type Env = Record<string, string | undefined>;

/** The API key, or null when unset. Spaces and line breaks from a pasted value are dropped. */
export function geminiKey(env: Env): string | null {
  return env.GEMINI_API_KEY?.replace(/\s+/g, "") || null;
}

/** The lanes a Gemini job may take, in order. With no key set it is the AI Gateway lane alone, as before. */
export function geminiPaths(env: Env): GeminiPath[] {
  return [...(geminiKey(env) ? (["api"] as const) : []), "gateway"];
}

/** Reads the route the runner wrote, or null when it didn't write one. */
export function readRoute(raw: string): Route | null {
  try {
    const data = JSON.parse(raw) as Route;
    return data && Array.isArray(data.attempts) ? { ran: data.ran ?? null, attempts: data.attempts } : null;
  } catch {
    return null;
  }
}

const NAMES: Record<GeminiPath, string> = { api: "the Gemini API key", gateway: "AI Gateway" };

/** The line the job's status post carries: which path ran, and why not the one before. Null when there was no route. */
export function routeNote(route: Route | null): string | null {
  if (!route || route.attempts.length === 0) return null;
  const failed = route.attempts.filter((each) => each.result !== "ok").map((each) => each.path);
  const why = failed.map((path) => NAMES[path]).join(" and ");
  if (route.ran === null) return `Gemini ran on ${why || NAMES.api} and it failed.`;
  if (failed.length === 0) return `Ran on ${NAMES[route.ran]}.`;
  return `Ran on ${NAMES[route.ran]}: ${why} couldn't be used (credits or quota used up, key refused, or the CLI unavailable).`;
}

/**
 * The runner, kept as text with no template placeholders so it can be written into the sandbox as is. It runs the
 * lanes it is given, in order (`--paths api,gateway`), for a job folder (`--dir`) and a work folder
 * (`--work`): the prompt is `<dir>/prompt.md`, the gateway command `<dir>/gateway.sh`.
 * It writes `<dir>/result.json` in Claude Code's result shape and `<dir>/route.json` (which path ran).
 * A failure is sorted by `classify`: money, quota or key trouble moves to the next lane, once; a rate limit or
 * outage is retried with backoff (GEMINI_BACKOFF_MS) on the same lane; anything else ends the job. A missing CLI
 * falls back to the gateway.
 */
export const GEMINI_RUN_SCRIPT = String.raw`#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");

/**
 * Sorts a failed Gemini call by its error text: "switch" (money, quota or key: the next lane may work), "retry"
 * (a rate limit or an outage: wait and ask again on the same path) or "other". Reads the API's JSON body wherever the
 * CLI put it, including inside another JSON string.
 */
function classify(text) {
  const t = String(text || "").replace(/\\"/g, '"');
  const code = Number((/"code"\s*:\s*(\d{3})\b/.exec(t) || /\b(?:status|http|error)[ :]+(\d{3})\b/i.exec(t) || [])[1]) || 0;
  const status = (/"status"\s*:\s*"([A-Z_]+)"/.exec(t) || /\b(RESOURCE_EXHAUSTED|FAILED_PRECONDITION|UNAUTHENTICATED|PERMISSION_DENIED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED)\b/.exec(t) || [])[1] || "";
  if (code === 402 || /prepayment credits are depleted|payment required/i.test(t)) return "switch";
  if (code === 401 || code === 403 || status === "UNAUTHENTICATED" || status === "PERMISSION_DENIED" || /API_KEY_INVALID|API key not valid/i.test(t)) return "switch";
  if (status === "FAILED_PRECONDITION") return "switch";
  if (code === 429 || (!code && /\b429\b/.test(t))) {
    // An explicit reason outranks wording: "Too many requests" with reason quota_exceeded is still a quota.
    const reason = (/"reason"\s*:\s*"([^"]+)"/.exec(t) || [])[1] || "";
    if (/^quota_exceeded$/i.test(reason)) return "switch";
    if (/^(rate_limit_exceeded|too_many_requests)$/i.test(reason)) return "retry";
    if (/rate_limit_exceeded|too_many_requests|too many requests|PerMinute/i.test(t)) return "retry";
    if (/quota_exceeded|exceeded your current quota|PerDay|billing|depleted/i.test(t)) return "switch";
    return "retry";
  }
  if (status === "RESOURCE_EXHAUSTED") return "switch";
  if (code >= 500 || status === "UNAVAILABLE" || status === "INTERNAL" || status === "DEADLINE_EXCEEDED" || /overloaded/i.test(t)) return "retry";
  return "other";
}

function arg(name) {
  const at = process.argv.indexOf("--" + name);
  return at === -1 ? "" : process.argv[at + 1] || "";
}

/** The CLI's JSON result: its answer, or the error it reports. */
function read(stdout) {
  const raw = String(stdout || "").trim();
  for (const start of [0, raw.indexOf("{"), raw.lastIndexOf("\n{") + 1]) {
    if (start < 0) continue;
    try {
      const data = JSON.parse(raw.slice(start));
      if (data && typeof data === "object") {
        if (data.error) return { answer: "", message: String((data.error && data.error.message) || "unknown error"), detail: JSON.stringify(data.error) };
        if (typeof data.response === "string") return { answer: data.response, message: "", detail: "" };
      }
    } catch {}
  }
  return { answer: "", message: "", detail: "" };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const dir = arg("dir");
  const work = arg("work") || process.cwd();
  const paths = arg("paths").split(",").filter(Boolean);
  const backoff = (process.env.GEMINI_BACKOFF_MS || "5000,15000,45000").split(",").map(Number).filter((n) => n >= 0);
  const attempts = [];
  let child = null;

  const finish = (ran, code) => {
    fs.writeFileSync(path.join(dir, "route.json"), JSON.stringify({ ran, attempts }));
    process.exit(code);
  };
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      if (child) child.kill("SIGTERM");
      process.exit(143);
    });
  }
  const note = (text) => fs.appendFileSync(path.join(dir, "errors.log"), text + "\n");

  const spawnOnce = (via, prompt) =>
    new Promise((resolve) => {
      const env = { ...process.env, NO_BROWSER: "true" };
      delete env.GOOGLE_API_KEY;
      delete env.GOOGLE_GENAI_USE_VERTEXAI;
      delete env.GOOGLE_GENAI_USE_GCA;
      delete env.GOOGLE_CLOUD_PROJECT;
      const args = ["-p", "Do the job described on standard input.", "-o", "json", "-y", "--skip-trust"];
      if (/^[\w.-]+$/.test(process.env.GEMINI_CLI_MODEL || "")) args.push("-m", process.env.GEMINI_CLI_MODEL);
      let out = "";
      let err = "";
      try {
        child = cp.spawn("gemini", args, { cwd: work, env, stdio: ["pipe", "pipe", "pipe"] });
      } catch (error) {
        return resolve({ unavailable: true, code: 127, out, err: String(error && error.message) });
      }
      child.on("error", (error) => resolve({ unavailable: true, code: 127, out, err: String(error && error.message) }));
      child.stdout.on("data", (chunk) => (out = (out + chunk).slice(-1000000)));
      child.stderr.on("data", (chunk) => (err = (err + chunk).slice(-20000)));
      child.stdin.on("error", () => {});
      child.on("close", (code) => resolve({ unavailable: false, code: code === null ? 1 : code, out, err }));
      child.stdin.end(prompt);
    });

  const prompt = fs.readFileSync(path.join(dir, "prompt.md"), "utf8");
  let skipRest = false;
  for (const via of paths) {
    if (via === "gateway") {
      const ran = cp.spawnSync("bash", [path.join(dir, "gateway.sh")], { cwd: work, stdio: ["ignore", "ignore", fs.openSync(path.join(dir, "errors.log"), "a")] });
      const good = ran.status === 0;
      attempts.push({ path: "gateway", result: good ? "ok" : "failed" });
      return finish(good ? "gateway" : null, ran.status === null ? 1 : ran.status);
    }
    if (skipRest) continue;
    let result = "failed";
    let last = null;
    for (let tries = 0; ; tries += 1) {
      last = await spawnOnce(via, prompt);
      const { answer, message, detail } = read(last.out);
      if (!last.unavailable && last.code === 0 && answer) {
        fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ subtype: "success", is_error: false, result: answer }));
        attempts.push({ path: via, result: "ok" });
        return finish(via, 0);
      }
      if (last.unavailable) {
        result = "unavailable";
        break;
      }
      const tail = String(last.err).slice(-4000);
      // The whole structured error (code, status, reason, message) is classified, not just its message.
      let kind = classify(detail || message);
      if (kind === "other") kind = classify(tail);
      note("[" + via + "] " + (message || tail).slice(0, 400));
      result = kind;
      if (kind === "retry" && tries < backoff.length) {
        await sleep(backoff[tries]);
        continue;
      }
      break;
    }
    attempts.push({ path: via, result });
    if (result === "unavailable") {
      skipRest = true;
      continue;
    }
    // Only money, quota and key trouble moves on. A rate limit or outage that never cleared, or anything else, ends the job.
    const next = paths[paths.indexOf(via) + 1];
    const moves = result === "switch";
    if (!moves || !next) {
      const { message } = read(last.out);
      fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ subtype: "error", is_error: true, result: (message || String(last.err).slice(-300) || "Gemini failed").slice(0, 500) }));
      return finish(null, last.code || 1);
    }
  }
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify({ subtype: "error", is_error: true, result: "No Gemini path could run." }));
  finish(null, 1);
}

module.exports = { classify, read };
if (require.main === module) main().catch((error) => {
  process.stderr.write("gemini-run: " + (error && error.message) + "\n");
  process.exit(1);
});
`;
