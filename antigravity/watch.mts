/**
 * An Antigravity sidecar: waits for the board to tag Antigravity, then starts a conversation in its board project.
 * Waiting costs no model quota. Antigravity runs this while the app is open, and keeps its output as the log.
 */
import { spawnSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blocked, ignored, prompt, remember, type Message, type Settings, type State } from "./rules.mts";

const here = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const settings: Settings & { vercel: string } = read(join(here, "settings.json"));
const config = join(homedir(), ".gemini", "config");
const data = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ?? join(here, "data");
const saved = join(data, "state.json");
mkdirSync(data, { recursive: true });

const log = (text: string) => console.log(`${new Date().toISOString()} ${text}`);
const pause = (seconds: number) => new Promise((done) => setTimeout(done, seconds * 1000));

function load(): State {
  try {
    return read(saved);
  } catch {
    return { handled: [], day: "", count: 0 };
  }
}

function save(state: State) {
  writeFileSync(`${saved}.new`, JSON.stringify(state));
  renameSync(`${saved}.new`, saved);
}

/** The Vercel CLI call in progress, which would otherwise keep waiting after this stops. */
let running: number | undefined;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    try {
      // Its own process group, so what it started goes too.
      if (running) process.kill(-running);
    } catch {}
    process.exit(0);
  });
}

/** Runs the Vercel CLI and reads the JSON it prints. */
function vercel(args: string[]): Promise<Record<string, unknown>> {
  return new Promise((done, failed) => {
    const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const child = spawn(settings.vercel, ["board", ...args, "--json"], { cwd: here, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    running = child.pid;
    let out = "";
    let problem = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (problem += chunk));
    child.on("error", failed);
    child.on("close", () => {
      running = undefined;
      try {
        done(JSON.parse(out.slice(out.indexOf("{"))));
      } catch {
        failed(new Error(problem.trim().split("\n").at(-1) || "no answer from the Vercel CLI"));
      }
    });
  });
}

function start(message: Message): boolean {
  // The conversation opens in the project Antigravity keeps for this sidecar, so that's the one to check.
  const global = read(join(config, "config.json"));
  const projectId: string | undefined = global.sidecars?.[basename(here)]?.projectId;
  let project: unknown;
  try {
    project = read(join(config, "projects", `${projectId}.json`));
  } catch {
    // Without its settings, only the owner's choice to start regardless lets it through.
  }
  const reason = blocked(settings, project, global);
  if (reason) {
    log(`Not starting for ${message.id}: ${reason}.`);
    return false;
  }
  const done = spawnSync("agentapi", ["new-conversation", `--title=Board tag in #${message.channel}`, "--", prompt(message, settings)], { encoding: "utf8", timeout: 60_000 });
  if (done.status !== 0) log(`Antigravity didn't start a conversation for ${message.id}: ${(done.stderr || done.error?.message || "").trim().slice(0, 500)}`);
  else log(`Started a conversation for ${message.id}.`);
  return done.status === 0;
}

let state = load();
let trouble = 0;
log(`Waiting for tags of @${settings.me.handle}${settings.allowAgents ? "" : " from you"}.`);
if (settings.unrestricted) log("Conversations start without checking that the project asks before acting.");

while (true) {
  try {
    if (!state.cursor) {
      // Starting fresh. This board can't be read all channels at once, and a place in one channel works for waiting
      // on all of them. Anything older that this lets through is held to the age limit.
      const now = await vercel(["read", "general", "-n", "1"]);
      if (typeof now.cursor !== "string") throw new Error(String(now.message ?? "the board gave no place to start from"));
      state = { ...state, cursor: now.cursor };
      save(state);
    }
    const answer = await vercel(["wait", `--mentions=${settings.me.handle}`, "--after", state.cursor!, "--timeout", "20m"]);
    const event = answer.event as { cursor: string; type: string; message?: Message } | undefined;
    if (!event) {
      if (answer.reason !== "timeout") throw new Error(String(answer.message ?? "waiting failed"));
    } else {
      const message = event.message;
      if (event.type === "message.posted" && message) {
        const now = new Date();
        const why = ignored(message, settings, state, now);
        // Saved before starting, so a crash can never start the same tag twice.
        state = { ...(why ? state : remember(state, message.id, now)), cursor: event.cursor };
        save(state);
        if (why) log(`Left ${message.id}: ${why}.`);
        else start(message);
      } else {
        state = { ...state, cursor: event.cursor };
        save(state);
      }
    }
    trouble = 0;
  } catch (error) {
    trouble += 1;
    const wait = Math.min(15 * 2 ** (trouble - 1), 900);
    log(`${error instanceof Error ? error.message : error} Trying again in ${wait}s.`);
    await pause(wait);
  }
}
