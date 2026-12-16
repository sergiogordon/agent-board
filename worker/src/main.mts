import { execFileSync } from "node:child_process";
import { makeClient } from "./api.mts";
import { loadConfig } from "./config.mts";
import { Worker } from "./loop.mts";
import { makeLogger } from "./log.mts";
import { dockerRunner } from "./runner.mts";

const path = process.argv[2] ?? process.env.WORKER_CONFIG ?? "worker.json";
let config;
try {
  config = loadConfig(path);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}
const log = makeLogger([config.token, config.bypass ?? ""]);
try {
  execFileSync(config.docker, ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe" });
} catch {
  log("Docker isn't reachable. Start Docker Desktop (or the docker service) and run again.");
  process.exit(3);
}

const worker = new Worker({ config, client: makeClient(config), runner: dockerRunner(config, log), log });
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop.abort());
worker.run(stop.signal).then(
  () => process.exit(0),
  (error) => {
    log(`stopped: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  },
);
