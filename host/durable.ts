/**
 * Durable Objects on a Bun process: one SQLite file per DO, a serialized
 * mailbox per instance, and a Proxy stub so the Worker's RPC calls
 * (`stub.getNodes()`, `stub.applyOps(...)`) keep working unchanged.
 *
 * Deliberate limits (P1): one process, no cross-process naming, no hibernatable
 * WebSockets yet, no point-in-time restore. See docs/selfhost-p1-gaps.md.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { DurableObject, type DurableObjectId, type DurableObjectState } from "./cf-workers";

type Bindable = string | number | bigint | boolean | null | Uint8Array;

function bindable(value: unknown): Bindable {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  )
    return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Date) return value.getTime();
  throw new TypeError(`DO sql shim: unsupported bind value ${typeof value}`);
}

/** Mirrors workerd's SqlStorageCursor closely enough for Worker code. */
class SqlCursor<T> implements Iterable<T> {
  private rows?: T[];
  private columns?: string[];

  constructor(
    private readonly db: Database,
    private readonly query: string,
    private readonly params: Bindable[],
  ) {}

  private load(): T[] {
    if (!this.rows) {
      try {
        // bun's prepare() silently runs ONLY the first statement of a
        // multi-statement string, and DO migrations hand whole DDL blocks to
        // one exec. send non-row-returning no-param statements through
        // db.exec(), which runs them all.
        if (
          this.params.length === 0 &&
          !/^\s*(?:select|pragma|with|values|explain)\b/i.test(this.query)
        ) {
          this.db.exec(this.query);
          this.rows = [];
          this.columns = [];
          return this.rows;
        }
        this.rows = this.db
          .prepare(this.query)
          .all(...(this.params as never[])) as T[];
        this.columns = (Object.keys(this.rows[0] ?? {}) as string[]).slice();
      } catch (err) {
        throw new Error(
          `DO sql: ${(err as Error).message}\n--- sql ---\n${this.query}`,
        );
      }
    }
    return this.rows;
  }

  /** workerd's sql.exec runs the statement at call time, not on iteration.
   *  Anything unconsumed (e.g. `CREATE TABLE IF NOT EXISTS meta`) must still
   *  execute, so DoStorage.exec warms the cursor before returning it. */
  warm(): this {
    this.load();
    return this;
  }

  toArray(): T[] {
    return this.load().slice();
  }

  one(): T {
    const rows = this.load();
    if (rows.length !== 1)
      throw new Error(`Expected exactly one row, got ${rows.length}`);
    return rows[0];
  }

  raw<R = unknown[]>(options?: { columnNames?: boolean }): R[] {
    const rows = this.load() as Record<string, unknown>[];
    const out = rows.map((row) => Object.values(row) as unknown) as R[];
    if (options?.columnNames) return [this.columnNames as unknown as R, ...out];
    return out;
  }

  get columnNames(): string[] {
    this.load();
    return this.columns ?? [];
  }

  get rowsRead(): number {
    return 0;
  }

  get rowsWritten(): number {
    return 0;
  }

  [Symbol.iterator](): Iterator<T> {
    return this.load()[Symbol.iterator]();
  }
}

/** ctx.storage: sql + transactionSync + the account-deletion/backup helpers. */
class DoStorage {
  readonly sql: {
    exec: <T = Record<string, unknown>>(
      query: string,
      ...bindings: unknown[]
    ) => SqlCursor<T>;
    databaseSize: number;
  };

  private depth = 0;

  constructor(private readonly db: Database) {
    this.sql = {
      exec: <T>(query: string, ...bindings: unknown[]) =>
        new SqlCursor<T>(db, query, bindings.map(bindable)).warm(),
      get databaseSize() {
        return 0;
      },
    };
  }

  transactionSync<T>(callback: () => T): T {
    // Re-entrant: an outer transaction already owns the connection.
    if (this.depth > 0) return callback();
    this.depth++;
    try {
      return this.db.transaction(callback)();
    } finally {
      this.depth--;
    }
  }

  async deleteAll(): Promise<void> {
    const tables = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as { name: string }[];
    const drop = this.db.transaction(() => {
      for (const { name } of tables) {
        this.db.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
      }
    });
    drop();
  }

  // Bookmarks back the admin point-in-time restore. P1 has no WAL history to
  // rewind, so reads return a stable token and the restore path fails loudly
  // instead of silently discarding data.
  async getCurrentBookmark(): Promise<string> {
    return "p1-bookmark";
  }

  async getBookmarkForTime(_timestamp: number | Date): Promise<string> {
    return "p1-bookmark";
  }

  async onNextSessionRestoreBookmark(_bookmark: string): Promise<string> {
    throw new Error(
      "selfhost: point-in-time restore is not implemented yet (tracked in the P4 gap list)",
    );
  }

  async setAlarm(_scheduledTime: number | Date): Promise<void> {}
  async getAlarm(): Promise<number | null> {
    return null;
  }
  async deleteAlarm(): Promise<void> {}

  async get<T>(_key: string): Promise<T | undefined> {
    return undefined;
  }
  async put<T>(_key: string, _value: T): Promise<void> {}
  async delete(_key: string): Promise<boolean> {
    return false;
  }
  async list<T>(_options?: unknown): Promise<Map<string, T>> {
    return new Map();
  }
}

class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next as Promise<T>;
  }
}

interface Instance {
  obj: Record<string | symbol, unknown>;
  mutex: Mutex;
  ready: Promise<unknown>;
}

export interface NamespaceOptions {
  env: unknown;
  /** Directory holding one subdirectory per DO class. */
  dir: string;
}

function safeFileName(name: string): string {
  return encodeURIComponent(name).replaceAll("%", "_");
}

export class DoNamespace {
  private readonly instances = new Map<string, Instance>();

  constructor(
    private readonly ctor: new (
      ctx: DurableObjectState,
      env: never,
    ) => unknown,
    private readonly className: string,
    private readonly options: NamespaceOptions,
  ) {}

  private getOrCreate(name: string): Instance {
    const existing = this.instances.get(name);
    if (existing) return existing;

    const dir = join(this.options.dir, this.className);
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, `${safeFileName(name)}.db`), {
      create: true,
    });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");

    let queue: Promise<unknown> = Promise.resolve();
    const storage = new DoStorage(db);
    const id: DurableObjectId = {
      name,
      toString: () => name,
      equals: (other) => other?.name === name,
    };

    const ctx = {
      id,
      storage,
      blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
        queue = queue.then(fn);
        return queue as Promise<T>;
      },
      waitUntil(): void {},
      passThroughOnException(): void {},
      abort(reason?: unknown): never {
        throw new Error(
          `Durable Object aborted: ${
            reason instanceof Error ? reason.message : String(reason ?? "")
          }`,
        );
      },
      acceptWebSocket(): void {
        throw new Error("selfhost: DO WebSockets are not implemented yet (P3)");
      },
      getWebSockets(): WebSocket[] {
        return [];
      },
    } as unknown as DurableObjectState;

    // Construction is synchronous: `blockConcurrencyWhile` calls inside the
    // constructor have already extended `queue` by the time we capture it.
    const obj = new this.ctor(ctx, this.options.env as never) as Instance["obj"];
    const instance: Instance = { obj, mutex: new Mutex(), ready: queue };
    this.instances.set(name, instance);
    return instance;
  }

  private stubFor(name: string): unknown {
    const instance = this.getOrCreate(name);
    const namespace = this;
    const id: DurableObjectId = {
      name,
      toString: () => name,
      equals: (other) => other?.name === name,
    };

    return new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then") return undefined; // not a thenable
          if (prop === "id") return id;
          if (prop === "name") return name;
          if (prop === "toString")
            return () => `[DurableObjectStub ${namespace.className}/${name}]`;
          if (typeof prop !== "string") return undefined;
          return (...args: unknown[]) =>
            instance.ready.then(() =>
              instance.mutex.run(() => {
                const fn = instance.obj[prop];
                if (typeof fn !== "function")
                  throw new TypeError(
                    `${namespace.className}/${name} has no method ${prop}()`,
                  );
                // Bound to the instance: calling `fn(...)` detached leaves
                // `this` undefined inside the DO's private helpers.
                return Reflect.apply(
                  fn as (...a: unknown[]) => unknown,
                  instance.obj,
                  args,
                );
              }),
            );
        },
      },
    );
  }

  idFromName(name: string): DurableObjectId {
    return { name, toString: () => name, equals: (o) => o?.name === name };
  }

  idFromString(hex: string): DurableObjectId {
    return this.idFromName(hex);
  }

  newUniqueId(): DurableObjectId {
    return this.idFromName(crypto.randomUUID());
  }

  get(id: DurableObjectId): unknown {
    return this.stubFor(id.name ?? id.toString());
  }

  getByName(name: string): unknown {
    return this.stubFor(name);
  }

  /** Test-only escape hatch: direct access to the instance object. */
  _instance(name: string): Instance {
    return this.getOrCreate(name);
  }
}

export function createNamespace(
  ctor: new (ctx: DurableObjectState, env: never) => unknown,
  className: string,
  options: NamespaceOptions,
): DoNamespace {
  return new DoNamespace(ctor, className, options);
}

export { DurableObject };
