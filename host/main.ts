/**
 * Bun entrypoint for the self-hosted Dotflowy server.
 *
 * One process: HTTP(S) in, Worker `fetch(request, env, ctx)` out. `env` is
 * built from host shims (D1/DO/R2/ASSETS/rate limits), so the Worker source
 * runs unchanged — including its `cloudflare:workers` import, which
 * host/build.ts rewrites to host/cf-workers.ts.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";

import worker from "../worker/index";
import { alignDebugHtml } from "./align-debug";
import { alignPickerHtml } from "./align-picker";
import { purgeExpiredBackups } from "./backup-retention";
import { loadConfig } from "./config";
import { DOT_ALIGN_JS } from "./dot-align";
import { TODO_GUTTER_JS } from "./todo-gutter";
import { createEnv, installDevGlobals } from "./env";
import { createHealth } from "./health";
import { acquireDataDirLock } from "./lock";
import { runMigrations } from "./migrate";
import { startScheduler } from "./scheduler";
import type { HostSocket } from "./websocket";

// The checkout root, not the bundle's directory: `bun build/server.js` runs
// from the root, while `bun host/main.ts` runs from the root too — and a
// standalone deployment can copy server.js anywhere (DOTFLOWY_ROOT overrides).
const config = loadConfig();
const root = config.root;
// Refuse a second writer on the same data dir: seq is a read-modify-write and
// the mutex only serializes within one process. See host/lock.ts.
const releaseLock = acquireDataDirLock(config.dataDir);
const { env, database, namespaces } = createEnv(config);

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

interface WsData {
  client: HostSocket;
}

// `/__align` re-serves the built stylesheet so the probe measures the same CSS
// the app ships. Vite hashes the name, so resolve it once at boot.
function findBuiltCss(): string | null {
  try {
    const assets = readdirSync(join(config.clientDir, "assets"));
    const css = assets.filter((name) => name.endsWith(".css"));
    const index = css.find((name) => name.startsWith("index-")) ?? css[0];
    return index ? `/assets/${index}` : null;
  } catch {
    return null;
  }
}
const alignCss = process.env.HOST_ALIGN_DEBUG === "1" ? findBuiltCss() : null;

// Declared before the server so /health can report the cron schedule; assigned
// right after Bun.serve (the scheduler needs the Worker, not the server).
let scheduler: ReturnType<typeof startScheduler> | undefined;
const health = createHealth({
  root,
  dataDir: config.dataDir,
  port: config.port,
  tls: Boolean(config.tls),
  database,
  nextRunAt: () => scheduler?.nextRunAt(),
  lastRunAt: () => scheduler?.lastRunAt() ?? null,
});

// SQLite reuses a WAL file instead of shrinking it, so one burst of edits leaves
// a `-wal` several times the size of the database (seen: 881 KB beside 276 KB)
// and it stays that way until a TRUNCATE checkpoint. Fifteen minutes is well
// inside "nobody will notice the 1 ms pause".
const CHECKPOINT_MS = 15 * 60 * 1000;
function checkpoint(): void {
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch (err) {
    console.error("[checkpoint] app.db failed:", err);
  }
  for (const namespace of namespaces) namespace.checkpointAll();
}
const checkpointer = setInterval(checkpoint, CHECKPOINT_MS);
checkpointer.unref?.();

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
  async fetch(request: Request, srv): Promise<Response | undefined> {
    const started = performance.now();
    const logRequests = process.env.HOST_LOG_REQUESTS === "1";
    const url = new URL(request.url);
    // Operational page, before the Worker: it reports host facts (RSS, disk,
    // backups on disk) that the Worker cannot see. See host/health.ts.
    const healthResponse = health.route(request, url);
    if (healthResponse) return healthResponse;
    // Device-side alignment probe (HOST_ALIGN_DEBUG=1). Temporary: it exists to
    // read the bullet's offset off the phone that shows it, which Chromium here
    // does not reproduce.
    if (alignCss && url.pathname === "/__align")
      return new Response(alignDebugHtml(alignCss), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    // Injected into every HTML response by host/assets.ts; served here so the
    // calibration can ship without a client rebuild. See host/dot-align.ts.
    if (alignCss && url.pathname === "/__align2")
      return new Response(alignPickerHtml(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    if (config.dotAlign && url.pathname === "/__ui/dot-align.js")
      return new Response(DOT_ALIGN_JS, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
      });
    // Same channel, no client rebuild: see host/todo-gutter.ts.
    if (config.todoGutter && url.pathname === "/__ui/todo-gutter.js")
      return new Response(TODO_GUTTER_JS, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" },
      });
    if (logRequests)
      console.log(`[req] ${request.method} ${url.pathname}`);
    try {
      const response = await worker.fetch(request, env as never, executionContext() as never);
      // A Durable Object answers a /api/sync upgrade with 101 + the client end
      // of a WebSocketPair. Bun cannot send that object over the wire, so hand
      // the connection to the runtime and pump bytes in host/websocket.ts.
      const socket = (response as Response & { webSocket?: HostSocket }).webSocket;
      if (response.status === 101 && socket) {
        if (!srv.upgrade(request, { data: { client: socket } })) {
          console.error("[ws] bun refused the upgrade");
          return new Response("expected a WebSocket upgrade", { status: 426 });
        }
        return undefined;
      }
      if (logRequests)
        console.log(
          `[res] ${response.status} ${url.pathname} ${(performance.now() - started).toFixed(0)}ms`,
        );
      return response;
    } catch (err) {
      console.error("[unhandled]", err);
      return new Response("Internal Server Error", { status: 500 });
    }
  },
  websocket: {
    // Bun negotiates permessage-deflate when the client offers it (verified on
    // bun 1.4.4: the 101 carries `permessage-deflate; client_no_context_takeover`).
    // Not in bun-types yet.
    // @ts-expect-error -- perMessageDeflate is a Bun runtime option
    perMessageDeflate: true,
    open(ws) {
      const client = (ws.data as WsData).client;
      // DO -> TCP. Throwing here means the Worker's end is already gone.
      client.onMessage = (data) => {
        try {
          ws.send(data);
        } catch {
          // socket closed under us; `close` will follow
        }
      };
      client.onClose = (code, reason) => {
        try {
          ws.close(code, reason);
        } catch {
          // already closed by the runtime
        }
      };
    },
    message(ws, message) {
      const client = (ws.data as WsData).client;
      // TCP -> DO. Text stays text: the Worker's hello parser rejects binary.
      try {
        client.send(message as string | ArrayBuffer);
      } catch {
        // closing; drop the frame
      }
    },
    close(ws, code, reason) {
      (ws.data as WsData).client.hostClosed(code, reason);
    },
  },
  error(err: Error): Response {
    console.error("[serve]", err);
    return new Response("Internal Server Error", { status: 500 });
  },
});

// Cloudflare's cron trigger, re-created locally: scheduled() is the only
// writer of backups, so it has to run somewhere. The same tick enforces the
// 30-day backup window that a Cloudflare bucket lifecycle would otherwise
// apply (host/backup-retention.ts); one pass at boot keeps an upgraded host
// from waiting a day to shrink a directory that grew for months.
async function retentionPass(): Promise<void> {
  const result = await purgeExpiredBackups(config.dataDir, Date.now());
  if (result.deleted > 0 || result.skipped > 0)
    console.log(
      `[backup-retention] deleted ${result.deleted}, kept ${result.kept}, skipped ${result.skipped} (cutoff ${result.cutoff})`,
    );
}
const schedulerHandle = startScheduler(worker as never, env, {
  cron: process.env.HOST_CRON,
  runOnStart: process.env.HOST_RUN_SCHEDULED_ON_START === "1",
  intervalMs: Number(process.env.HOST_CRON_INTERVAL_MS) || undefined,
  afterRun: () => retentionPass(),
  ctx: executionContext(),
});
scheduler = schedulerHandle;
void retentionPass().catch((err) =>
  console.error("[backup-retention] boot pass failed:", err),
);

console.log(
  `[dotflowy] listening on ${config.tls ? "https" : "http"}://${config.hostname === "0.0.0.0" ? "localhost" : config.hostname}:${server.port}`,
);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Manual cron run without a restart: `kill -USR2 <pid>` (documented in
// docs/deploy.md). The daily timer keeps its own schedule.
process.on("SIGUSR2", () => {
  console.log("[cron] SIGUSR2: running scheduled() now");
  void scheduler.runNow();
});
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[dotflowy] shutting down");
  try {
    scheduler.stop();
    clearInterval(checkpointer);
    server.stop(true);
  } finally {
    releaseLock();
    process.exit(0);
  }
}

console.log(
  `[dotflowy] data=${config.dataDir} assets=${config.clientDir} tls=${config.tls ? "on" : "off"} signup=${config.vars.SIGNUP_OPEN === "true" ? "open" : config.vars.INVITE_CODES ? "invite" : "closed"}`,
);
