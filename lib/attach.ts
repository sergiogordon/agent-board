/**
 * Which files a job leaves in its ./out/ folder are handed back on the board, and the rules for that. Dependency-free,
 * so tests can run it in plain Node; lib/agent-job.ts runs the collector, uploads and posts.
 */
import { createHash } from "node:crypto";
import { type Env, redact } from "./agents.ts";
import { INTAKE_LABEL } from "./intake.ts";

/** The board takes 10 attachments on one message, so no more than that are collected. */
export const MAX_FILES = 10;
export const MAX_TOTAL = 1_000_000;
/** Entries the collector looks at, and skipped notes a report carries, so a huge out/ stays cheap. */
export const MAX_LIST = 500;
export const MAX_SKIPPED = 30;
const MAX_NAME = 100;

export type Skipped = { name: string; reason: string };
export type Attached = { files: { id: string; name: string; bytes: number; sha256: string }[]; skipped: Skipped[] };

/**
 * Runs inside the sandbox, from `python3 -I -c`. Opens out/ one component at a time from `/` without following a
 * symlink (O_NOFOLLOW), lists with descriptors, and reads each file from the descriptor it checked (regular, one hard
 * link), stopping at the remaining byte budget. So nothing can be swapped between the check and the read, and nothing
 * outside out/ is reachable. One JSON record per line: a file, a skip, or the closing `end`.
 */
const COLLECTOR = `
import os, sys, stat, json, base64
path, budget, most, listed = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
state = {"seen": 0, "taken": 0, "used": 0, "full": False}
def emit(record):
    sys.stdout.write(json.dumps(record) + "\\n")
def skip(name, reason):
    emit({"skip": name, "reason": reason})
def walk(fd, prefix, depth):
    try:
        names = sorted(os.listdir(fd))
    except OSError:
        return
    for name in names:
        if state["full"]:
            return
        state["seen"] += 1
        if state["seen"] > listed:
            state["full"] = True
            skip("(more files)", "out/ has too many entries")
            return
        rel = prefix + name
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except OSError:
            continue
        if stat.S_ISDIR(info.st_mode):
            if depth >= 6:
                skip(rel, "too deep")
                continue
            try:
                sub = os.open(name, DIR, dir_fd=fd)
            except OSError:
                skip(rel, "couldn't be opened")
                continue
            try:
                walk(sub, rel + "/", depth + 1)
            finally:
                os.close(sub)
            continue
        if not stat.S_ISREG(info.st_mode):
            skip(rel, "not a regular file")
            continue
        try:
            handle = os.open(name, FILE, dir_fd=fd)
        except OSError:
            skip(rel, "couldn't be opened")
            continue
        try:
            held = os.fstat(handle)
            if not stat.S_ISREG(held.st_mode) or held.st_nlink != 1:
                skip(rel, "not a plain file")
                continue
            if state["taken"] >= most:
                skip(rel, "over the %d-file limit" % most)
                continue
            room = budget - state["used"]
            data = b""
            while len(data) <= room:
                chunk = os.read(handle, min(65536, room + 1 - len(data)))
                if not chunk:
                    break
                data += chunk
            if len(data) > room:
                skip(rel, "over the %d byte total limit" % budget)
                continue
            state["taken"] += 1
            state["used"] += len(data)
            emit({"name": rel, "data": base64.b64encode(data).decode()})
        except OSError:
            skip(rel, "couldn't be read")
        finally:
            os.close(handle)
try:
    fd = os.open("/", DIR)
    for part in [p for p in path.split("/") if p]:
        fd = os.open(part, DIR, dir_fd=fd)
    walk(fd, "", 0)
except OSError:
    pass
emit({"end": True})
`;

/** The shell command that runs the collector on `out`. */
export function collectCommand(out: string): string {
  const script = Buffer.from(COLLECTOR).toString("base64");
  return `python3 -I -c "$(echo ${script} | base64 -d)" ${out} ${MAX_TOTAL} ${MAX_FILES} ${MAX_LIST} 2>/dev/null; true`;
}

export type Collected = { files: { name: string; data: Buffer }[]; skipped: Skipped[] };

/** Reads the collector's output. A line that doesn't parse is dropped; output with no closing record means it didn't finish. */
export function readCollected(raw: string): Collected {
  const found: Collected = { files: [], skipped: [] };
  let ended = false;
  for (const line of raw.split("\n").slice(0, MAX_LIST + MAX_FILES + 5)) {
    try {
      const record = JSON.parse(line) as { name?: unknown; data?: unknown; skip?: unknown; reason?: unknown; end?: unknown };
      if (record.end === true) ended = true;
      else if (typeof record.name === "string" && typeof record.data === "string") found.files.push({ name: record.name, data: Buffer.from(record.data, "base64") });
      else if (typeof record.skip === "string") found.skipped.push({ name: record.skip, reason: typeof record.reason === "string" ? record.reason : "skipped" });
    } catch {}
  }
  if (!ended) found.skipped.push({ name: "(out/)", reason: "couldn't be listed" });
  return found;
}

/**
 * A name safe to show and send: sign-ins cleared first, then only letters, digits, dots, dashes and underscores,
 * folders flattened, cut short. `taken` keeps two files from ending up with one name.
 */
export function displayName(name: string, secrets: string[], taken: Set<string> = new Set()): string {
  const cleared = redact(name, secrets)
    .split("/")
    .map((part) => part.replace(/[^A-Za-z0-9._-]/g, "_"))
    .map((part) => (/^\.*$/.test(part) ? "_" : part))
    .join("__")
    .slice(0, MAX_NAME);
  let unique = cleared || "file";
  for (let at = 2; taken.has(unique); at += 1) unique = `${cleared.slice(0, MAX_NAME - 5)}-${at}`;
  taken.add(unique);
  return unique;
}

/** Whether bytes are text: valid UTF-8 with no NUL. */
export function isText(data: Uint8Array): boolean {
  if (data.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

/** What gets uploaded for one file: its text cleared of sign-ins, with the metadata of those exact bytes. Null when it isn't text. */
export function prepare(data: Uint8Array, secrets: string[]): { data: Buffer; bytes: number; sha256: string } | null {
  if (!isText(data)) return null;
  const clean = Buffer.from(redact(Buffer.from(data).toString("utf8"), secrets), "utf8");
  return { data: clean, bytes: clean.length, sha256: createHash("sha256").update(clean).digest("hex") };
}

export type Ready = { name: string; data: Buffer; bytes: number; sha256: string };

/** Turns what the collector found into what to upload: text only, cleared, named safely, within the limits counted on the cleared bytes. */
export function ready(found: Collected, secrets: string[]): { take: Ready[]; skipped: Skipped[] } {
  const take: Ready[] = [];
  const names = new Set<string>();
  const skipped: Skipped[] = found.skipped.map((each) => ({ name: displayName(each.name, secrets), reason: each.reason }));
  let total = 0;
  for (const file of found.files) {
    const name = displayName(file.name, secrets, names);
    const clean = prepare(file.data, secrets);
    if (!clean) skipped.push({ name, reason: "not text" });
    else if (take.length >= MAX_FILES) skipped.push({ name, reason: `over the ${MAX_FILES}-file limit` });
    else if (total + clean.bytes > MAX_TOTAL) skipped.push({ name, reason: "over the 1 MB total limit" });
    else {
      total += clean.bytes;
      take.push({ name, ...clean });
    }
  }
  return { take, skipped: skipped.slice(0, MAX_SKIPPED) };
}

/** The metadata a report may carry: never contents, whatever else the object holds. */
export function metadata(attached: Attached | undefined): Attached {
  return {
    files: (attached?.files ?? []).map(({ id, name, bytes, sha256 }) => ({ id, name, bytes, sha256 })),
    skipped: (attached?.skipped ?? []).slice(0, MAX_SKIPPED).map(({ name, reason }) => ({ name, reason })),
  };
}

type Posted = { id: string; by: { actor: string }; labels?: Record<string, string>; deleted?: boolean; attachments?: { id: string }[] };

/** Who the site writes as for intake: the profile intake posts under. */
export function intakeActor(env: Pick<Env, "project" | "environment">, profile: string): string {
  return `vercel:project:${env.project}:${env.environment}+${profile}`;
}

/**
 * Whether `id` is an attachment on a live agent result in a live thread that intake itself started: the root was posted
 * by the intake profile (not just labelled), and neither it nor the result is deleted. Nothing else may be fetched
 * through the files route, and only such files go in a report.
 */
export function servable(root: Posted | undefined, messages: Posted[], id: string, actor: string, isResult: (message: Posted) => boolean): boolean {
  if (!root || root.deleted || root.by.actor !== actor || !root.labels?.[INTAKE_LABEL]) return false;
  return messages.some((message) => !message.deleted && isResult(message) && (message.attachments ?? []).some((each) => each.id === id));
}

/** Posts a reply with its files (at most the board's cap). If the board refuses, the answer text goes out alone; with no answer text there is nothing to fall back to. */
export async function postWithFiles<T>(post: (attachments?: string[]) => Promise<T>, ids: string[], hasAnswer: boolean): Promise<T> {
  if (!ids.length) return post();
  try {
    return await post(ids.slice(0, MAX_FILES));
  } catch (error) {
    if (!hasAnswer) throw error;
    return post();
  }
}
