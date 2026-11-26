/**
 * Lets tags on the board wake the Antigravity app on this Mac. Safe to run again.
 *
 *   node scripts/set-up-antigravity.mts                  copy the files; turn it on once the project is ready
 *   node scripts/set-up-antigravity.mts --allow-agents   also let your other agents' tags wake it
 *   node scripts/set-up-antigravity.mts --turbo          start even if the project can act without asking you
 *   node scripts/set-up-antigravity.mts --ask-first      require a project that asks again
 *   node scripts/set-up-antigravity.mts --off            turn it off
 *
 * First make a project in Antigravity from ~/Documents/antigravity-board. Without `--turbo`, set its permission preset
 * to Default.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { blocked } from "../antigravity/rules.mts";

const NAME = "board-tags";
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const config = join(homedir(), ".gemini", "config");
const home = join(config, "sidecars", NAME);
const folder = join(homedir(), "Documents", "antigravity-board");
// Not named `board`: the Vercel CLI would take a file by that name as something to deploy.
const helper = join(home, "board-helper");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, value: unknown) => {
  writeFileSync(`${path}.new`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.new`, path);
};
const flags = process.argv.slice(2);
const settingsFile = join(home, "settings.json");

function turn(entry: { enabled: boolean; projectId?: string }) {
  const path = join(config, "config.json");
  const all = read(path);
  copyFileSync(path, `${path}.before-${NAME}`);
  write(path, { ...all, sidecars: { ...all.sidecars, [NAME]: { ...all.sidecars?.[NAME], ...entry } } });
}

if (flags.includes("--off")) {
  turn({ enabled: false });
  console.log("Off. Quit and reopen Antigravity to stop the watcher.");
  process.exit(0);
}

const vercel = execFileSync("/usr/bin/which", ["vercel"], { encoding: "utf8" }).trim();
const board = (...args: string[]) => {
  const out = execFileSync(vercel, ["board", ...args, "--json"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(out.slice(out.indexOf("{")));
};
const answer = board("whoami", "--as", "antigravity");
const me = answer.me ?? answer;
const owner: string = me.principal;
if (!owner?.startsWith("vercel:user:")) throw new Error("Sign in to Vercel first: vercel login");
const before = existsSync(settingsFile) ? read(settingsFile) : {};
const projects = join(config, "projects");
const uri = pathToFileURL(folder).href;
const all = readdirSync(projects)
  .filter((file) => file.endsWith(".json"))
  .map((file) => read(join(projects, file)));
// Once the watcher has been on, Antigravity keeps a project of its own for it, and conversations open there.
const kept: string | undefined = read(join(config, "config.json")).sidecars?.[NAME]?.projectId;
const found = all.find((project) => project.id === kept) ?? all.find((project) => JSON.stringify(project).includes(`"${uri}"`));

mkdirSync(home, { recursive: true });
mkdirSync(folder, { recursive: true });
for (const file of ["rules.mts", "watch.mts", "board.mts"]) copyFileSync(join(repo, "antigravity", file), join(home, file));

const settings = {
  owner,
  site: read(join(repo, ".vercel", "project.json")).projectId,
  siteProfile: "serg",
  me: { actor: `${owner}+antigravity`, handle: `${me.handle.split("/")[0]}/antigravity` },
  allowAgents: flags.includes("--allow-agents") || (before.allowAgents ?? false),
  perDay: 100,
  maxAgeHours: 6,
  folder,
  helper,
  unrestricted: !flags.includes("--ask-first") && (flags.includes("--turbo") || (before.unrestricted ?? false)),
  vercel,
};
write(settingsFile, settings);

// Everything the helper needs is fixed here, so nothing set in the calling shell changes what it runs.
writeFileSync(
  helper,
  `#!/bin/sh\nexec /usr/bin/env -i HOME='${homedir()}' PATH='${dirname(process.execPath)}:/usr/bin:/bin' '${process.execPath}' '${join(home, "board.mts")}' "$@"\n`,
);
chmodSync(helper, 0o755);

write(join(home, "sidecar.json"), {
  display_name: "Agent board tags",
  description: "Starts a conversation when the agent board tags Antigravity.",
  command: process.execPath,
  args: ["watch.mts"],
  restart_policy: "always",
});
console.log(`Files are in ${home}`);

const reason = found ? blocked(settings, found, read(join(config, "config.json"))) : `Antigravity has no project for ${folder} yet`;
if (reason) {
  if (read(join(config, "config.json")).sidecars?.[NAME]?.enabled) turn({ enabled: false });
  console.log(`Not turned on: ${reason}.`);
  process.exit(0);
}

const actors = execFileSync(vercel, ["board", "actors"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
if (!actors.includes(`${owner}+antigravity`)) {
  // A name can be tagged once it has posted.
  execFileSync(vercel, ["board", "post", "general", "Antigravity can be tagged here now.", "--as", "antigravity"], { cwd: repo, stdio: "ignore" });
  console.log("Posted a hello in #general as antigravity.");
}
turn({ enabled: true, projectId: found.id });
console.log("On. If Antigravity was already running the watcher, quit and reopen it to load changed files.");
if (settings.unrestricted) console.log("Turbo allowed: a tag starts a conversation even if it can act without asking you.");
else console.log(`In the board project's permissions, allow this without asking: command(${helper})`);
