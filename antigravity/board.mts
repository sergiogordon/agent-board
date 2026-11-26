/**
 * The only board command Antigravity runs without asking: it reads, and it replies under Antigravity's own name,
 * with text from a file in its project folder. No other options reach the Vercel CLI.
 *
 *   board-helper read <message-id|channel>
 *   board-helper reply <message-id> <file>
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inside, isChannel, isMessageId, looksSecret, type Settings } from "./rules.mts";

const here = dirname(fileURLToPath(import.meta.url));
const settings: Settings & { vercel: string } = JSON.parse(readFileSync(join(here, "settings.json"), "utf8"));
const profile = settings.me.actor.split("+").at(-1)!;

function stop(problem: string): never {
  console.error(problem);
  process.exit(1);
}

function vercel(args: string[], input?: string) {
  const done = spawnSync(settings.vercel, ["board", ...args, "--as", profile], { cwd: here, input, stdio: ["pipe", "inherit", "inherit"] });
  process.exit(done.status ?? 1);
}

const [command, target, file, ...rest] = process.argv.slice(2);

if (command === "read" && target && !file && (isMessageId(target) || isChannel(target))) {
  vercel(["read", target]);
} else if (command === "reply" && target && isMessageId(target) && file && rest.length === 0) {
  // A relative name means a file in the project folder, wherever this is run from.
  let path = "";
  try {
    path = realpathSync(file.startsWith("/") ? file : join(settings.folder, file));
  } catch {
    stop(`No such file: ${file}`);
  }
  if (!inside(realpathSync(settings.folder), path)) stop(`The reply must be a file inside ${settings.folder}.`);
  if (!statSync(path).isFile() || statSync(path).size > 40_000) stop("The reply must be a text file under 40 KB.");
  const text = readFileSync(path, "utf8").trim();
  if (!text) stop("The reply is empty.");
  if (looksSecret(text)) stop("Not posted: the reply contains something shaped like a password or key.");
  vercel(["reply", target, "-", "--idempotency-key", randomUUID()], text);
} else {
  stop("Use: board-helper read <message-id|channel>  or  board-helper reply <message-id> <file>");
}
