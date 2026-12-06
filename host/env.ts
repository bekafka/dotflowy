/**
 * Builds the Worker `env` object from a HostConfig: real D1/DO shims backed by
 * SQLite files, an R2 shim backed by the data directory, in-process rate
 * limiters, and the plain-string vars the Worker reads.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { UserOutlineDO } from "../worker/outline-do";
import { ShardDO } from "../worker/retained-shard";
import { createAssets } from "./assets";
import { createI18n } from "./i18n";
import type { HostConfig } from "./config";
import { D1DatabaseShim } from "./d1";
import { createNamespace, type DoNamespace } from "./durable";
import { installWebSocketGlobals } from "./websocket";

/** File-backed R2: enough of the API for backups and admin snapshot restore. */
class R2BucketShim {
  constructor(private readonly root: string) {}

  private pathFor(key: string): string {
    const safe = key
      .split("/")
      .map((part) => part.replaceAll("..", "_"))
      .join(sep);
    return join(this.root, safe);
  }

  async put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    _options?: unknown,
  ): Promise<{ key: string; size: number }> {
    const file = this.pathFor(key);
    mkdirSync(join(file, ".."), { recursive: true });
    const bytes =
      typeof value === "string" ? new TextEncoder().encode(value) : value;
    await Bun.write(file, bytes);
    return { key, size: bytes.byteLength ?? bytes.length };
  }

  async get(key: string): Promise<R2ObjectBodyShim | null> {
    const file = this.pathFor(key);
    if (!statSync(file, { throwIfNoEntry: false })) return null;
    return new R2ObjectBodyShim(file, key);
  }

  async head(key: string): Promise<{ key: string; size: number } | null> {
    const file = this.pathFor(key);
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat ? { key, size: stat.size } : null;
  }

  /** workerd's delete takes one key or many (worker/backup.ts
   *  deleteOutlineBackups deletes a whole page at once). */
  async delete(key: string | string[]): Promise<void> {
    const keys = Array.isArray(key) ? key : [key];
    await Promise.all(
      keys.map((one) =>
        Bun.file(this.pathFor(one))
          .delete()
          .catch(() => {}),
      ),
    );
  }

  async list(options?: { prefix?: string; cursor?: string }): Promise<{
    objects: { key: string; size: number; uploaded: Date }[];
    truncated: boolean;
  }> {
    const prefix = options?.prefix ?? "";
    const objects: { key: string; size: number; uploaded: Date }[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          const key = relative(this.root, full).split(sep).join("/");
          if (!key.startsWith(prefix)) continue;
          const stat = statSync(full);
          objects.push({ key, size: stat.size, uploaded: stat.mtime });
        }
      }
    };
    if (statSync(this.root, { throwIfNoEntry: false })) walk(this.root);
    objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return { objects, truncated: false };
  }
}

class R2ObjectBodyShim {
  readonly uploaded: Date;

  constructor(
    private readonly file: string,
    readonly key: string,
  ) {
    this.uploaded = statSync(file).mtime;
  }

  get size(): number {
    return statSync(this.file).size;
  }

  async text(): Promise<string> {
    return Bun.file(this.file).text();
  }

  async json<T = unknown>(): Promise<T> {
    return (await Bun.file(this.file).json()) as T;
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return Bun.file(this.file).arrayBuffer();
  }
}

/** Fixed-window limiter matching the wrangler `simple` rate-limit bindings. */
class RateLimitShim {
  private readonly buckets = new Map<string, { start: number; count: number }>();

  // Not `limit`: a parameter property of that name would shadow the `limit()`
  // method on the prototype with a number, and the Worker calls
  // `env.WAITLIST_LIMIT.limit({ key })` expecting a function.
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

  const outlineNamespace = createNamespace(
    UserOutlineDO as unknown as new (ctx: never, env: never) => unknown,
    "UserOutlineDO",
    {
      env: { SENTRY_DSN: config.vars.SENTRY_DSN, BACKUPS: backups },
      dir: join(config.dataDir, "dos"),
    },
  );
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
    UNFURL_LIMIT: new RateLimitShim(30, 60),
    WAITLIST_LIMIT: new RateLimitShim(10, 60),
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
