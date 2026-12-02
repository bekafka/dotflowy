/**
 * Bun entrypoint for the self-hosted Dotflowy server.
 *
 * One process: HTTP(S) in, Worker `fetch(request, env, ctx)` out. `env` is
 * built from host shims (D1/DO/R2/ASSETS/rate limits), so the Worker source
 * runs unchanged — including its `cloudflare:workers` import, which
 * host/build.ts rewrites to host/cf-workers.ts.
 */

import { join, resolve } from "node:path";

import worker from "../worker/index";
import { loadConfig } from "./config";
import { createEnv, installDevGlobals } from "./env";
import { acquireDataDirLock } from "./lock";
import { runMigrations } from "./migrate";

const root = resolve(import.meta.dir, "..");
const config = loadConfig(root);
// Refuse a second writer on the same data dir: seq is a read-modify-write and
// the mutex only serializes within one process. See host/lock.ts.
const releaseLock = acquireDataDirLock(config.dataDir);
const { env, database } = createEnv(config);

runMigrations(database, join(root, "migrations"));
installDevGlobals();

/** Minimal ExecutionContext: waitUntil keeps promises alive, not awaited. */
function executionContext(): { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void } {
  return {
    waitUntil(promise: Promise<unknown>) {
      Promise.resolve(promise).catch((err) => console.error("[waitUntil]", err));
    },
    passThroughOnException() {},
  };
}

const server = Bun.serve({
  port: config.port,
  hostname: config.hostname,
  ...(config.tls
    ? {
        tls: {
          cert: Bun.file(config.tls.certFile),
          key: Bun.file(config.tls.keyFile),
        },
      }
    : {}),
  async fetch(request: Request): Promise<Response> {
    const started = performance.now();
    const logRequests = process.env.HOST_LOG_REQUESTS === "1";
    if (logRequests)
      console.log(`[req] ${request.method} ${new URL(request.url).pathname}`);
    try {
      const response = await worker.fetch(request, env as never, executionContext() as never);
      if (logRequests)
        console.log(
          `[res] ${response.status} ${new URL(request.url).pathname} ${(performance.now() - started).toFixed(0)}ms`,
        );
      return response;
    } catch (err) {
      console.error("[unhandled]", err);
      return new Response("Internal Server Error", { status: 500 });
    }
  },
  error(err: Error): Response {
    console.error("[serve]", err);
    return new Response("Internal Server Error", { status: 500 });
  },
});

console.log(
  `[dotflowy] listening on ${config.tls ? "https" : "http"}://${config.hostname === "0.0.0.0" ? "localhost" : config.hostname}:${server.port}`,
);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[dotflowy] shutting down");
  try {
    server.stop(true);
  } finally {
    releaseLock();
    process.exit(0);
  }
}

console.log(
  `[dotflowy] data=${config.dataDir} assets=${config.clientDir} tls=${config.tls ? "on" : "off"} signup=${config.vars.SIGNUP_OPEN === "true" ? "open" : config.vars.INVITE_CODES ? "invite" : "closed"}`,
);
