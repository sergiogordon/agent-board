import { spawn } from "node:child_process";
import { chmodSync, constants, fstatSync, lchownSync, readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS } from "./adapters.mts";
import type { Claimed, Outcome } from "./api.mts";
import type { Config } from "./config.mts";
import { containerName, dockerArgs } from "./docker.mts";
import type { Logger } from "./log.mts";

export type Result = { outcome: Outcome; answer?: string; problem?: string };
export type Handle = {
  done: Promise<Result>;
  /** Ends the job now. Its result is then `stopped`, whatever the container was doing. */
  kill(): void;
};
export type Runner = { start(job: Claimed, progress: (text: string) => void): Handle };

const MAX_ANSWER = 60_000;

function readCapped(path: string, max: number): string {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return "";
      const size = info.size;
      const buffer = Buffer.alloc(Math.min(size, max));
      readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** The git arguments that clone with the read token for this one call only: nothing is written to the checkout's config. */
export function cloneArgs(repo: string, token: string | undefined, dest: string): string[] {
  const header = token ? ["-c", `http.extraheader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`] : [];
  return [...header, "clone", "--quiet", "--depth", "50", "--", `https://github.com/${repo}.git`, dest];
}

function run(bin: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<{ code: number | null; err: string }> {
  return new Promise((done) => {
    const child = spawn(bin, args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"], env });
    let err = "";
    child.stderr?.on("data", (chunk) => (err = (err + chunk).slice(-2000)));
    child.on("error", (error) => done({ code: null, err: error.message }));
    child.on("close", (code) => done({ code, err }));
    if (input !== undefined) child.stdin?.end(input);
  });
}

// Only walk the fresh checkout before the container starts. Never follow repository symlinks.
function giveToWorker(path: string, directory = true) {
  if (process.getuid?.() === 1000) return;
  if (process.getuid?.() !== 0) throw new Error("Run the daemon as uid 1000 on a Linux filesystem.");
  if (directory) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      giveToWorker(join(path, entry.name), entry.isDirectory());
    }
  }
  lchownSync(path, 1000, 1000);
}

/** Runs each job in its own container. Everything made on the host for a job is deleted when it ends. */
export function dockerRunner(config: Config, log: Logger): Runner {
  return {
    start(job, progress) {
      const deadline = Date.now() + job.seconds * 1000;
      let killed = false;
      let timedOut = false;
      let child: ReturnType<typeof spawn> | undefined;
      const name = containerName(job.id);
      const stop = () => void run(config.docker, ["kill", name]);

      const done = (async (): Promise<Result> => {
        const adapter = ADAPTERS[job.agent];
        if (!Object.hasOwn(ADAPTERS, job.agent) || !config.agents.includes(job.agent)) return { outcome: "failed", problem: `This worker has no CLI for ${job.agent}.` };
        const command = adapter.command(job.model);
        if (!command) return { outcome: "failed", problem: "Invalid or unknown model for this worker." };
        mkdirSync(config.workRoot, { recursive: true, mode: 0o700 });
        const root = mkdtempSync(join(config.workRoot, "job-"));
        const work = join(root, "work");
        const out = join(root, "out");
        const secrets = [job.readToken ?? "", Buffer.from(`x-access-token:${job.readToken ?? ""}`).toString("base64")];
        const clean = (text: string) => secrets.reduce((safe, secret) => (secret.length >= 8 ? safe.split(secret).join("[removed]") : safe), text);
        try {
          mkdirSync(work, { mode: 0o700 });
          mkdirSync(out, { mode: 0o700 });
          const login = join(root, "auth.json");
          try {
            const key = process.env.AI_GATEWAY_API_KEY?.trim();
            if (!adapter.login && !key) return {outcome:"failed", problem:"Missing AI_GATEWAY_API_KEY."};
            const auth = adapter.login ? readFileSync(join(config.home, adapter.login), "utf8") : key!;
            secrets.push(auth);
              if (job.agent === "codex" || auth.trimStart().startsWith("{")) {
              // Keep login values out of progress, failures and answers, just as Sandbox does.
              JSON.parse(auth, (_key, value) => {
                if (typeof value === "string" && value.length >= 12) secrets.push(value);
                return value;
            });
            }
            writeFileSync(login, auth, { mode: 0o600, flag: "wx" });
          } catch {
            return { outcome: "failed", problem: `Cannot stage the ${job.agent} login.` };
          }
          giveToWorker(login, false);
          giveToWorker(out);
          if (job.repo) {
            const cloned = await run(config.git, cloneArgs(job.repo, job.readToken, work), undefined, { ...process.env, GIT_TERMINAL_PROMPT: "0" });
            if (cloned.code !== 0) return { outcome: "failed", problem: clean(`Couldn't clone ${job.repo}: ${cloned.err.trim().slice(-300)}`) };
          }
          chmodSync(work, 0o700);
          giveToWorker(work);
          if (killed) return { outcome: "stopped" };
          if (Date.now() >= deadline) return { outcome: "timeout" };
          const args = dockerArgs(config, { name, work, out, login, command });
          let buffer = "";
          let errors = "";
          let problem = "";
          const code = await new Promise<number | null>((finish) => {
            child = spawn(config.docker, args, { stdio: ["pipe", "pipe", "pipe"] });
            const timer = setTimeout(() => {
              timedOut = true;
              stop();
            }, Math.max(0, deadline - Date.now()));
            child.stdout?.on("data", (chunk) => {
              buffer += chunk;
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              for (const line of lines) {
                const text = adapter.progress(clean(line));
                if (typeof text === "string") progress(text);
                else if (text) problem = text.problem;
              }
            });
            child.stderr?.on("data", (chunk) => (errors = (errors + chunk).slice(-2000)));
            child.on("error", (error) => {
              errors = error.message;
              clearTimeout(timer);
              finish(null);
            });
            child.on("close", (exit) => {
              clearTimeout(timer);
              finish(exit);
            });
            child.stdin?.on("error", () => {});
            child.stdin?.end(job.prompt);
          });
          if (killed) return { outcome: "stopped" };
          if (timedOut) return { outcome: "timeout", answer: clean(readCapped(join(out, "answer.md"), MAX_ANSWER)) || undefined };
          const answer = clean(readCapped(join(out, "answer.md"), MAX_ANSWER)).trim();
          if (code === 0 && answer) return { outcome: "ok", answer };
          return { outcome: "failed", problem: clean(problem || errors.trim()).slice(-500) || `The CLI exited with ${code ?? "an error"} and no answer.` };
        } finally {
          rmSync(root, { recursive: true, force: true });
          log(`job ${job.id}: cleaned up`);
        }
      })();

      return {
        done,
        kill() {
          killed = true;
          stop();
          child?.kill();
        },
      };
    },
  };
}
