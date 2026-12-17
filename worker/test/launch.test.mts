import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerRunner } from "../src/runner.mts";
import { parseConfig } from "../src/config.mts";

test("entrypoint prepares a private Docker-only Codex home", t => {
  const home = mkdtempSync(join(tmpdir(), "entry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = readFileSync(fileURLToPath(new URL("../entrypoint.sh", import.meta.url)), "utf8");
  writeFileSync(join(home, "fake"), "{}");
  execFileSync("sh", ["-c", script.replaceAll("/run/login/auth.json", join(home, "fake")), "entry", "true"], { env: { ...process.env, CODEX_HOME: home } });
  const config = readFileSync(join(home, "config.toml"), "utf8");
  assert.match(config, /approval_policy = "never"/);
  assert.match(config, /default_permissions = "board"/);
  assert.match(config, /\[permissions.board.filesystem\]\s+":root" = "write"/);
  assert.match(config, /\[permissions.board.network\]\s+enabled = true/);
  assert.match(config, /cli_auth_credentials_store = "file"/);
  assert.equal(statSync(join(home, "auth.json")).mode & 0o777, 0o600);
});

test("private staging, clone permissions, model argv, CLI failures and cleanup", async t => {
  const home = mkdtempSync(join(tmpdir(), "runner-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".codex"));
  const login = join(home, ".codex/auth.json");
  writeFileSync(login, '{"tokens":{"access_token":"dummy-login-for-test"}}', { mode: 0o600 });
  const docker = join(home, "docker");
  const git = join(home, "git");
  writeFileSync(git, '#!/bin/sh\nfor dest do :; done\nmkdir "$dest/sub" && touch "$dest/sub/file" && ln -s "../../missing" "$dest/link"\n', { mode: 0o700 });
  writeFileSync(docker, `#!/bin/sh
set -eu
for arg do
  case "$arg" in
    *:/work) work=\${arg%:/work} ;;
    *:/out) out=\${arg%:/out} ;;
    *:/run/login/auth.json:ro) auth=\${arg%:/run/login/auth.json:ro} ;;
  esac
done
test "$(stat -c %u:%a "$work")" = 1000:700
test "$(stat -c %u:%a "$out")" = 1000:700
test "$(stat -c %u "$work/sub/file")" = 1000
test "$auth" = "$(dirname "$work")/auth.json"
test "$(stat -c %u:%a "$auth")" = 1000:600
grep -q dummy-login-for-test "$auth"
case " $* " in
  *" -m gpt-6-astra "*) echo ok > "$out/answer.md" ;;
  *" -m gpt-6-sol "*) cat "$auth" > "$out/answer.md" ;;
  *" -m gpt-6-codex "*) ln -s "$auth" "$out/answer.md" ;;
  *" -m unknown "*) echo '{"type":"turn.failed","error":{"message":"unknown model"}}'; exit 1 ;;
  *" -m "*) exit 2 ;;
  *) echo default > "$out/answer.md" ;;
esac
`, { mode: 0o700 });
  const config = { ...parseConfig({ board: "https://example.com", token: "x".repeat(20) }), home, workRoot: join(home, "jobs"), docker, git };
  const runner = dockerRunner(config, () => {});
  const run = (model?: string) => runner.start({ id: "1", claim: "c", repo: "a/b", agent: "codex", prompt: "", seconds: 60, leaseSeconds: 30, model }, () => {}).done;
  assert.deepEqual(await run("gpt-6-astra"), { outcome: "ok", answer: "ok" });
  assert.match((await run("gpt-6-sol")).answer ?? "", /\[removed\]/);
  assert.equal((await run("gpt-6-codex")).outcome, "failed");
  assert.match((await run("unknown")).problem ?? "", /unknown model/);
  assert.equal((await run("--bad")).outcome, "failed");
  assert.equal((await run()).answer, "default");
  assert.deepEqual(readdirSync(config.workRoot), []);
  assert.equal(statSync(login).mode & 0o777, 0o600);
});

test("worker validates each CLI model", async () => {
  const {ADAPTERS:a} = await import("../src/adapters.mts");
  assert.equal(a.antigravity.command("gemini-3.5-flash")?.[0],"agy");
  assert.equal(a.claude.command("anthropic/claude-sonnet-4.6")?.[0],"claude");
  for (const adapter of Object.values(a)) assert.equal(adapter.command("bogus"),null);
});
