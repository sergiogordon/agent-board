import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectCommand, displayName, intakeActor, MAX_FILES, MAX_TOTAL, metadata, postWithFiles, prepare, readCollected, ready, servable } from "../lib/attach.ts";
import { intakeReport } from "../lib/intake.ts";

const jobInfo = { agent: "claude" as const, thread: "t1", channel: "inbox", asked: "m1" };

/** Runs the real collector on a folder, as the sandbox would. */
function collect(dir: string, folder = "out") {
  return readCollected(execFileSync("bash", ["-c", collectCommand(join(dir, folder))], { encoding: "utf8", maxBuffer: 20_000_000 }));
}
const names = (found: { files: { name: string }[] }) => found.files.map((each) => each.name).sort();

test("a symlink in out/, or in a folder above it, to a login file is not read", () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-"));
  mkdirSync(join(dir, "out/sub"), { recursive: true });
  mkdirSync(join(dir, "secret"));
  writeFileSync(join(dir, "secret/auth.json"), "LOGIN");
  writeFileSync(join(dir, "out/ok.txt"), "fine");
  symlinkSync(join(dir, "secret/auth.json"), join(dir, "out/link.txt"));
  symlinkSync(join(dir, "secret"), join(dir, "out/sub/dir"));
  const found = collect(dir);
  assert.deepEqual(names(found), ["ok.txt"]);
  assert.ok(!JSON.stringify(found).includes(Buffer.from("LOGIN").toString("base64")));
  assert.deepEqual(found.skipped.map((each) => each.name).sort(), ["link.txt", "sub/dir"]);
  // out/ itself replaced by a link to another folder
  const swapped = mkdtempSync(join(tmpdir(), "attach-"));
  symlinkSync(join(dir, "secret"), join(swapped, "out"));
  assert.deepEqual(collect(swapped).files, []);
  // a link at a component above out/: the real folder is reached through it, so nothing is read
  const real = mkdtempSync(join(tmpdir(), "attach-"));
  mkdirSync(join(real, "work/out"), { recursive: true });
  writeFileSync(join(real, "work/out/x.txt"), "x");
  const above = mkdtempSync(join(tmpdir(), "attach-"));
  symlinkSync(join(real, "work"), join(above, "work"));
  assert.deepEqual(collect(above, "work/out").files, []);
});

test("a hard link to a file outside out/ is not read", () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "auth.json"), "LOGIN");
  linkSync(join(dir, "auth.json"), join(dir, "out/auth.txt"));
  const found = collect(dir);
  assert.deepEqual(found.files, []);
  assert.equal(found.skipped[0].name, "auth.txt");
});

test("a file that grows or is huge is read only up to the byte budget, not whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "out/a.txt"), "a".repeat(MAX_TOTAL - 5));
  writeFileSync(join(dir, "out/b.txt"), "b".repeat(3_000_000));
  writeFileSync(join(dir, "out/c.txt"), "ccc");
  const found = collect(dir);
  assert.deepEqual(names(found), ["a.txt", "c.txt"]);
  assert.match(found.skipped[0].reason, /total limit/);
});

test("more than 10 files: the extras are listed as skipped, not silently dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-"));
  mkdirSync(join(dir, "out"));
  for (let at = 0; at < MAX_FILES + 2; at += 1) writeFileSync(join(dir, `out/f${String(at).padStart(2, "0")}.txt`), "x");
  const found = collect(dir);
  assert.equal(found.files.length, MAX_FILES);
  assert.deepEqual(found.skipped.map((each) => each.name), ["f10.txt", "f11.txt"]);
});

test("a name with a newline or odd bytes stays one record", () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "out/a\nb.txt"), "x");
  assert.equal(collect(dir).files.length, 1);
});

test("output that never reaches the closing record is reported as not listed", () => {
  assert.equal(readCollected("").skipped[0].reason, "couldn't be listed");
});

test("a credential in a file name never leaves, in uploads or in skipped notes", () => {
  const login = "login-value-1234567890";
  const key = `ghp_${"a".repeat(30)}`;
  const { take, skipped } = ready(
    { files: [{ name: `${login}.txt`, data: Buffer.from("hi") }, { name: `bin-${key}`, data: Buffer.from([0, 1]) }], skipped: [{ name: `dir/${key}/x`, reason: "not a regular file" }] },
    [login],
  );
  const shown = JSON.stringify({ take: take.map((each) => each.name), skipped });
  assert.ok(!shown.includes(login) && !shown.includes("ghp_"));
  assert.match(displayName("../a b\u001b[2J/..", []), /^[A-Za-z0-9._-]+$/);
  assert.notEqual(displayName("x y", [], new Set(["x_y"])), "x_y");
});

test("the size counted is the scrubbed bytes, and a binary file is skipped", () => {
  const login = "login-value-1234567890";
  const raw = Buffer.from(`token=${login}\n`);
  const clean = prepare(raw, [login]);
  assert.ok(clean);
  assert.ok(!clean.data.toString().includes(login));
  assert.equal(clean.sha256, createHash("sha256").update(clean.data).digest("hex"));
  assert.equal(clean.bytes, clean.data.length);
  const long = "login-value-1234567890";
  const big = ready({ files: [{ name: "a", data: Buffer.from(`${long} `.repeat(Math.floor(MAX_TOTAL / 22))) }, { name: "b", data: Buffer.from([0xff, 0xfe]) }], skipped: [] }, [long]);
  assert.ok(big.take.reduce((sum, each) => sum + each.bytes, 0) <= MAX_TOTAL);
  assert.ok(big.skipped.some((each) => each.name === "b" && each.reason === "not text"));
});

test("the job report carries file metadata but never contents", () => {
  const attached = { files: [{ id: "a1", name: "x.patch", bytes: 4, sha256: "ab", text: "SECRET-BODY" } as never], skipped: [{ name: "big.txt", reason: "over limit", text: "SECRET-BODY" } as never] };
  const report = intakeReport(jobInfo, null, "done", new Date(0), "r1", () => null, attached);
  assert.deepEqual(report.files, [{ id: "a1", name: "x.patch", bytes: 4, sha256: "ab" }]);
  assert.ok(!JSON.stringify(report).includes("SECRET-BODY"));
  assert.deepEqual(metadata(undefined), { files: [], skipped: [] });
});

const env = { project: "prj", environment: "production" };
const actor = intakeActor(env, "grok-bot");
const root = { id: "t1", by: { actor }, labels: { intake: "grok-bot" } };
const result = { id: "r1", by: { actor: "vercel:project:prj:production+claude" }, labels: { claude: "result" }, attachments: [{ id: "f1" }] };
const isResult = (message: { labels?: Record<string, string> }) => message.labels?.claude === "result";

test("a file is served only from a live agent result in a thread the intake profile itself started", () => {
  assert.ok(servable(root, [root, result], "f1", actor, isResult));
  assert.ok(!servable({ ...root, by: { actor: "vercel:user:u_1" } }, [result], "f1", actor, isResult), "anyone can add the intake label");
  assert.ok(!servable({ ...root, labels: {} }, [result], "f1", actor, isResult), "a thread intake didn't label");
  assert.ok(!servable({ ...root, deleted: true } as never, [result], "f1", actor, isResult), "deleted root");
  assert.ok(!servable(root, [{ ...result, deleted: true } as never], "f1", actor, isResult), "deleted result");
  assert.ok(!servable(root, [{ ...result, labels: {} }], "f1", actor, isResult), "not an agent result");
  assert.ok(!servable(root, [result], "other", actor, isResult), "an id that isn't attached there");
});

test("when the board rejects the attachments, the answer text is still posted without them", async () => {
  const calls: (string[] | undefined)[] = [];
  const post = async (attachments?: string[]) => {
    calls.push(attachments);
    if (attachments) throw new Error("rejected");
    return "posted";
  };
  assert.equal(await postWithFiles(post, ["f1", "f2"], true), "posted");
  assert.deepEqual(calls, [["f1", "f2"], undefined]);
  await assert.rejects(postWithFiles(post, ["f1"], false), /rejected/);
  calls.length = 0;
  await postWithFiles(async (attachments) => calls.push(attachments), Array.from({ length: 15 }, (_, at) => `f${at}`), true);
  assert.equal(calls[0]?.length, MAX_FILES, "no more than the board's 10 per message");
});
