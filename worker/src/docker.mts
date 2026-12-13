import type { Config } from "./config.mts";

export type RunSpec = { name: string; work: string; out: string; login: string; command: string[] };

/**
 * The whole `docker run` command for one job, as an argument list (never a shell string). Only three host paths are
 * visible inside: the job's checkout (/work), its output folder (/out) and the CLI's login file, read-only. The
 * container has no capabilities, can't gain any, can't write its root filesystem, and is bounded in memory, CPUs and
 * processes. Network egress stays on. The prompt is sent on stdin; no credential is passed in the environment.
 */
export function dockerArgs(config: Pick<Config, "image" | "memory" | "cpus" | "pids">, spec: RunSpec): string[] {
  return [
    "run", "--rm", "-i",
    "--name", spec.name,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,size=512m",
    "--tmpfs", "/home/worker:rw,exec,uid=1000,gid=1000,size=512m",
    "--pids-limit", String(config.pids),
    "--memory", config.memory,
    "--memory-swap", config.memory,
    "--cpus", config.cpus,
    "--user", "1000:1000",
    "-v", `${spec.work}:/work`,
    "-v", `${spec.out}:/out`,
    "-v", `${spec.login}:/run/login/auth.json:ro`,
    "-w", "/work",
    "-e", "CODEX_HOME=/home/worker/.codex",
    "-e", "HOME=/home/worker",
    config.image,
    ...spec.command,
  ];
}

/** Container names the daemon makes, so a stray one can be told from anyone else's. */
export function containerName(job: string): string {
  return `agent-board-job-${job.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80)}`;
}
