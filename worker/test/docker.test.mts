import assert from "node:assert/strict";
import { test } from "node:test";
import { dockerArgs } from "../src/docker.mts";
import { cloneArgs } from "../src/runner.mts";

const cfg = { image: "img:1", memory: "4g", cpus: "2", pids: 512 };
const spec = { name: "n", work: "/jobs/a/work", out: "/jobs/a/out", login: "/home/me/.codex/auth.json", command: ["codex", "exec", "-"] };

test("only the checkout, the output folder and the login (read-only) are mounted", () => {
  const args = dockerArgs(cfg, spec);
  const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
  assert.deepEqual(mounts, ["/jobs/a/work:/work", "/jobs/a/out:/out", "/home/me/.codex/auth.json:/run/login/auth.json:ro"]);
  assert.ok(!args.includes("--privileged") && !args.includes("--network") && !args.includes("--volumes-from"));
  assert.ok(!args.some((a) => a.includes("docker.sock")));
});

test("hardening and limits are present, and the command follows the image", () => {
  const args = dockerArgs(cfg, spec);
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(at("--cap-drop"), "ALL");
  assert.equal(at("--security-opt"), "no-new-privileges");
  assert.equal(at("--pids-limit"), "512");
  assert.equal(at("--memory"), "4g");
  assert.equal(at("--cpus"), "2");
  assert.equal(at("--user"), "1000:1000");
  assert.ok(args.includes("--read-only") && args.includes("--rm"));
  assert.deepEqual(args.slice(args.indexOf("img:1")), ["img:1", "codex", "exec", "-"]);
});

test("no credential travels in the environment", () => {
  const envs = dockerArgs(cfg, spec).filter((_, i, a) => a[i - 1] === "-e");
  assert.deepEqual(envs, ["CODEX_HOME=/home/worker/.codex", "HOME=/home/worker"]);
});

test("the clone passes the read token as a one-off header, not in the url", () => {
  const args = cloneArgs("o/r", "tok_abcdefgh", "/dest");
  assert.ok(args[1].startsWith("http.extraheader=Authorization: Basic "));
  assert.ok(!args.join(" ").includes("tok_abcdefgh"));
  assert.ok(args.includes("https://github.com/o/r.git"));
  assert.equal(cloneArgs("o/r", undefined, "/d")[0], "clone");
});
