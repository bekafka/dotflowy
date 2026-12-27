/**
 * Builds the Worker `env` object from a HostConfig: real D1/DO shims backed by
 * SQLite files, an R2 shim backed by the data directory, in-process rate
 * limiters, and the plain-string vars the Worker reads.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { UserOutlineDO } from "../worker/outline-do";
import { ShardDO } from "../worker/retained-shard";
import { createAssets } from "./assets";
import { createI18n } from "./i18n";
import type { HostConfig } from "./config";
import { D1DatabaseShim } from "./d1";
import { createNamespace, type DoNamespace } from "./durable";
import { R2BucketShim } from "./r2-bucket";
import { installWebSocketGlobals } from "./websocket";

/** Fixed-window limiter matching the wrangler `simple` rate-limit bindings. */
class RateLimitShim {
  private readonly buckets = new Map<string, { start: number; count: number }>();

  // Not `limit`: a parameter property of that name would shadow the `limit()`
  // method on the prototype with a number, and the Worker calls
  // `env.CAPTURE_LIMIT.limit({ key })` expecting a function.
  constructor(
    private readonly max: number,
    private readonly periodSeconds: number,
  ) {}

  async limit(options: { key: string }): Promise<{ success: boolean }> {
    const now = Date.now();
    const period = this.periodSeconds * 1000;
    const bucket = this.buckets.get(options.key);
    if (!bucket || now - bucket.start >= period) {
      this.buckets.set(options.key, { start: now, count: 1 });
      return { success: true };
    }
    bucket.count++;
    return { success: bucket.count <= this.max };
  }
}

/** `caches.default` stand-in: correct semantics, no persistence. */
const devCache = {
  async match(): Promise<undefined> {
    return undefined;
  },
  async put(): Promise<void> {},
};

export interface HostBindings {
  env: Record<string, unknown>;
  database: Database;
}

export function createEnv(config: HostConfig): {
  env: HostBindings;
  database: Database;
  namespaces: DoNamespace[];
} {
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(join(config.dataDir, "dos"), { recursive: true });
  mkdirSync(join(config.dataDir, "backups"), { recursive: true });

  const database = new Database(join(config.dataDir, "app.db"), { create: true });
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA foreign_keys = ON");

  // Shared, not re-created: a DO writes its daily snapshot through this same
  // bucket (worker/outline-do.ts writeBackup) and wipes it on account deletion
  // (deleteOutlineBackups), so it must point at the one directory the admin
  // restore route reads and host/health.ts counts.
  const backups = new R2BucketShim(join(config.dataDir, "backups"));
  // Private images and attachments (upstream v4.2 / v4.6). One directory per
  // outline object id plus a `state/` ledger, exactly as the Worker keys them.
  mkdirSync(join(config.dataDir, "images"), { recursive: true });
  const images = new R2BucketShim(join(config.dataDir, "images"));
  // Recovery (node history / offline edits) stays off unless the operator
  // opts in: it leans on storage alarms this host does not run yet.
  const recovery = {
    RECOVERY_MODE: config.vars.RECOVERY_MODE,
    NODE_HISTORY_USER_ID: config.vars.NODE_HISTORY_USER_ID,
    LOCAL_TEXT_USER_ID: config.vars.LOCAL_TEXT_USER_ID,
    OWNER_USER_ID: config.vars.OWNER_USER_ID,
  };

  const doEnv: Record<string, unknown> = {
    SENTRY_DSN: config.vars.SENTRY_DSN,
    BACKUPS: backups,
    IMAGES: images,
    ...recovery,
  };
  const outlineNamespace = createNamespace(
    UserOutlineDO as unknown as new (ctx: never, env: never) => unknown,
    "UserOutlineDO",
    {
      env: doEnv,
      dir: join(config.dataDir, "dos"),
    },
  );
  doEnv.USER_OUTLINE = outlineNamespace;
  const shardNamespace = createNamespace(
    ShardDO as unknown as new (ctx: never, env: never) => unknown,
    "ShardDO",
    { env: {}, dir: join(config.dataDir, "dos") },
  );

  const env: Record<string, unknown> = {
    ...config.vars,
    DB: new D1DatabaseShim(database),
    ASSETS: createAssets(
      config.clientDir,
      config.locale ? createI18n(config.locale.dir, config.locale.lang) : null,
      {
        scripts: [
          ...(config.dotAlign ? ["/__ui/dot-align.js"] : []),
          ...(config.todoGutter ? ["/__ui/todo-gutter.js"] : []),
        ],
      },
    ),
    USER_OUTLINE: outlineNamespace,
    SHARD: shardNamespace,
    BACKUPS: backups,
    IMAGES: images,
    UNFURL_LIMIT: new RateLimitShim(30, 60),
    CAPTURE_LIMIT: new RateLimitShim(60, 60),
  };

  return {
    env,
    database,
    namespaces: [outlineNamespace, shardNamespace],
  };
}

export function installDevGlobals(): void {
  // worker/unfurl.ts reads caches.default inside the request path, so a plain
  // global assignment before serving is enough.
  (globalThis as { caches?: unknown }).caches = { default: devCache };
  installWebSocketGlobals();
}
