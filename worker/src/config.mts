import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { KNOWN } from "./adapters.mts";

export type Config = {
  board: string;
  token: string;
  name: string;
  agents: string[];
  maxJobs: number;
  bypass?: string;
  image: string;
  memory: string;
  cpus: string;
  pids: number;
  workRoot: string;
  home: string;
  docker: string;
  git: string;
};

type Env = Record<string, string | undefined>;

/** Reads worker.json (if the path exists) and env overrides, and checks the result. Throws one readable Error. */
export function loadConfig(path: string | undefined, env: Env = process.env, known: string[] = KNOWN): Config {
  let file: Record<string, unknown> = {};
  if (path) {
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new Error(`Can't read the config file ${path}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  return parseConfig({ ...file, ...(env.WORKER_BOARD_URL ? { board: env.WORKER_BOARD_URL } : {}), ...(env.WORKER_TOKEN ? { token: env.WORKER_TOKEN } : {}), ...(env.WORKER_BYPASS ? { bypass: env.WORKER_BYPASS } : {}) }, env, known);
}

export function parseConfig(raw: Record<string, unknown>, env: Env = {}, known: string[] = KNOWN): Config {
  const problems: string[] = [];
  const text = (key: string, fallback?: string) => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !value.trim()) problems.push(`${key} must be a non-empty string`);
    return typeof value === "string" ? value.trim() : fallback;
  };
  const board = (text("board") ?? "").replace(/\/+$/, "");
  try {
    const url = new URL(board);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) problems.push("board must be an https address");
  } catch {
    problems.push("board must be the board's address, like https://agent-board.example.com");
  }
  const token = text("token") ?? "";
  if (token.length < 16) problems.push("token is missing or too short (copy it from the board's Workers panel)");
  const name = text("name", "worker")!;
  if (!/^[\w .-]{1,60}$/.test(name)) problems.push("name may use letters, digits, spaces, . _ - (60 at most)");
  const agents = raw.agents === undefined ? ["codex"] : raw.agents;
  if (!Array.isArray(agents) || agents.length === 0 || agents.some((each) => typeof each !== "string" || !known.includes(each))) problems.push(`agents must be a non-empty list from: ${known.join(", ")}`);
  const maxJobs = raw.maxJobs === undefined ? 1 : raw.maxJobs;
  if (!Number.isInteger(maxJobs) || (maxJobs as number) < 1 || (maxJobs as number) > 16) problems.push("maxJobs must be a whole number from 1 to 16");
  const pids = raw.pids === undefined ? 512 : raw.pids;
  if (!Number.isInteger(pids) || (pids as number) < 16) problems.push("pids must be a whole number of at least 16");
  const memory = text("memory", "4g")!;
  if (!/^\d+[kmg]$/i.test(memory)) problems.push("memory must look like 4g or 2048m");
  const cpus = text("cpus", "2")!;
  if (!/^\d+(\.\d+)?$/.test(cpus) || Number(cpus) <= 0) problems.push("cpus must be a positive number");
  const home = text("home", env.HOME ?? homedir())!;
  const bypass = text("bypass");
  if (problems.length > 0) throw new Error(`worker config problems:\n- ${problems.join("\n- ")}`);
  return {
    board,
    token,
    name,
    agents: agents as string[],
    maxJobs: maxJobs as number,
    bypass,
    image: text("image", "agent-board-worker:latest")!,
    memory,
    cpus,
    pids: pids as number,
    workRoot: text("workRoot", join(home, ".agent-board-worker", "jobs"))!,
    home,
    docker: text("docker", "docker")!,
    git: text("git", "git")!,
  };
}
