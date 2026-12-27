/**
 * Durable Objects on a Bun process: one SQLite file per DO, a serialized
 * mailbox per instance, and a Proxy stub so the Worker's RPC calls
 * (`stub.getNodes()`, `stub.applyOps(...)`) keep working unchanged.
 *
 * Deliberate limits: one process, no cross-process naming, WebSockets are
 * in-process (no hibernation), no point-in-time restore. See
 * docs/selfhost-p1-gaps.md.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { DurableObject, type DurableObjectId, type DurableObjectState } from "./cf-workers";
import { HostSocket } from "./websocket";

type Bindable = string | number | bigint | boolean | null | Uint8Array;

/** Live WebSocket count across every DO in this process — what the health page
 *  reports as "connections", since there is no `wrangler tail` here. */
let liveSockets = 0;
export function liveSocketCount(): number {
  return liveSockets;
}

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

/**
 * Coverage evidence for P2: every `transactionSync` site should be reached by a
 * real write at least once. With HOST_TRACE_TRANSACTIONS=1 the first hit of each
 * distinct call site is logged once, so the verification run can diff the log
 * against `grep -n transactionSync worker/*.ts`.
 */
const TRACE_TRANSACTIONS = process.env.HOST_TRACE_TRANSACTIONS === "1";
const tracedSites = new Set<string>();

function traceTransactionSite(): void {
  const stack = new Error("txn").stack ?? "";
  const frames = stack
    .split("\n")
    .map((line) => /((?:worker|src)\/[\w./-]+\.[jt]s):(\d+):\d+/.exec(line))
    .filter((match) => match !== null);
  // The first match is this file's own caller chain (host/durable.ts is
  // excluded by the pattern), so the frame here is the Worker call site the
  // bundle's inline source map points at.
  const frame = frames[0];
  const site = frame ? `${frame[1]}:${frame[2]}` : "unknown";
  if (tracedSites.has(site)) return;
  tracedSites.add(site);
  console.log(`[txn] first transactionSync at ${site}`);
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

  constructor(
    private readonly db: Database,
    /** Called after deleteAll so the namespace can drop this instance and let
     *  the next request re-construct it (workerd discards the object on wipe;
     *  keeping ours alive would leave the DO pointing at dropped tables). */
    private readonly onWipe?: () => void,
    private readonly kvFile?: string,
  ) {
    this.sql = {
      exec: <T>(query: string, ...bindings: unknown[]) =>
        new SqlCursor<T>(db, query, bindings.map(bindable)).warm(),
      get databaseSize() {
        return 0;
      },
    };
  }

  transactionSync<T>(callback: () => T): T {
    // Re-entrant, like workerd: a nested transactionSync joins the outer one
    // (it does not open a savepoint), so a throw rolls the whole unit back.
    if (this.depth > 0) return this.runTransactionBody(callback);

    if (TRACE_TRANSACTIONS) traceTransactionSite();

    // Manual BEGIN/COMMIT instead of bun's db.transaction(): it lets us decide
    // to ROLLBACK after the callback has returned (see the thenable check).
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const result = this.runTransactionBody(callback);
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction may already be gone (e.g. sqlite auto-rollback).
      }
      throw err;
    } finally {
      this.depth--;
    }
  }

  /**
   * workerd's transactionSync callbacks are synchronous by contract: an `async`
   * callback returns a promise, i.e. the body is still running when the
   * transaction closes, and any later write lands outside it. Refuse instead of
   * committing half a unit.
   */
  private runTransactionBody<T>(callback: () => T): T {
    const result = callback();
    if (
      result !== null &&
      typeof result === "object" &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      throw new Error(
        "selfhost: a transactionSync callback returned a promise — " +
          "await inside a synchronous transaction is refused (the writes made " +
          "after the await would land outside the transaction)",
      );
    }
    return result;
  }

  async deleteAll(): Promise<void> {
    const tables = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as { name: string }[];
    // Reuses transactionSync so it nests correctly if a wipe ever runs inside
    // an open transaction, and so a failed drop rolls back as a unit.
    this.transactionSync(() => {
      for (const { name } of tables) {
        this.db.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
      }
    });
    if (this.kvFile) rmSync(this.kvFile, { force: true });
    this.onWipe?.();
  }

  // Bookmarks back the admin point-in-time restore. This host keeps no page
  // history to rewind, so reads throw exactly like Cloudflare's local dev
  // runtime does; callers already treat that as "PITR unavailable" (the
  // snapshot restore path catches it and reports previousBookmark: null).
  // Returning a fake token here would make a restore look possible.
  async getCurrentBookmark(): Promise<string> {
    throw new Error(
      "selfhost: point-in-time restore is not available on this host (no page history; tracked in docs/selfhost-p1-gaps.md)",
    );
  }

  async getBookmarkForTime(_timestamp: number | Date): Promise<string> {
    throw new Error(
      "selfhost: point-in-time restore is not available on this host (no page history; tracked in docs/selfhost-p1-gaps.md)",
    );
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

  // Key-value storage. Upstream v4 keeps one durable flag here
  // ("backups-erased", written right after deleteAll), so it lives in a small
  // JSON file beside the database: it must survive the wipe that closes `db`.
  private readKv(): Record<string, unknown> {
    if (!this.kvFile) return {};
    try {
      return JSON.parse(readFileSync(this.kvFile, "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      return {};
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.readKv()[key] as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    if (!this.kvFile) return;
    writeFileSync(this.kvFile, JSON.stringify({ ...this.readKv(), [key]: value }));
  }
  async delete(key: string): Promise<boolean> {
    const all = this.readKv();
    if (!this.kvFile || !(key in all)) return false;
    delete all[key];
    writeFileSync(this.kvFile, JSON.stringify(all));
    return true;
  }
  /** workerd flushes its output gate; bun:sqlite writes are already durable. */
  async sync(): Promise<void> {}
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
  /**
   * `ctx.blockConcurrencyWhile` chain. Kept as a mutable box (not a promise
   * captured once) because the Worker calls it again later — during
   * `restoreToTime` and `restoreSnapshot` — and those calls must gate every
   * subsequent method, not just the constructor's.
   */
  gate: { tail: Promise<unknown> };
  /** TRUNCATE-checkpoint this object's WAL. See DoNamespace.checkpointAll. */
  checkpoint(): void;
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

  private getOrCreate(name: string): Instance {    const existing = this.instances.get(name);
    if (existing) return existing;

    const dir = join(this.options.dir, this.className);
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, `${safeFileName(name)}.db`), {
      create: true,
    });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");

    const gate = { tail: Promise.resolve() as Promise<unknown> };
    let instance: Instance | undefined;
    // Hibernation-API socket set. Unlike workerd this lives in memory, so a
    // restart drops live sockets — clients reconnect and resume from `since`.
    const sockets = new Set<HostSocket>();
    let objRef: Record<string, (...args: never[]) => unknown> | undefined;
    // Sockets are "events" too: serialize them with HTTP calls on the same
    // object, exactly like workerd's input gates do.
    const dispatch = (fn: () => unknown): void => {
      const inst = instance;
      if (!inst) return;
      void inst.gate.tail
        .then(() => inst.mutex.run(fn as () => void))
        .catch((err) => console.error("[ws]", err));
    };
    const storage = new DoStorage(db, () => {
      // wipe(): forget the instance so the next call re-runs migrations, and
      // drop its sockets (workerd discards the object, sockets included).
      this.instances.delete(name);
      for (const socket of sockets) socket.close(1001, "object wiped");
      sockets.clear();
      liveSockets = 0;
      db.close();
    }, join(dir, `${safeFileName(name)}.kv.json`));
    const id: DurableObjectId = {
      name,
      toString: () => name,
      equals: (other) => other?.name === name,
    };

    const ctx = {
      id,
      storage,
      blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
        const next = gate.tail.then(fn, fn);
        gate.tail = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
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
      acceptWebSocket(ws: HostSocket, tags?: string[]): void {
        ws.accept();
        ws.tags = tags ?? [];
        sockets.add(ws);
        liveSockets += 1;
        ws.onMessage = (data) => {
          dispatch(async () => {
            try {
              await objRef?.webSocketMessage?.(ws as never, data as never);
            } catch (err) {
              console.error("[ws] message handler failed", err);
              await objRef?.webSocketError?.(ws as never);
            }
          });
        };
        ws.onClose = (code, reason) => {
          if (sockets.delete(ws)) liveSockets -= 1;
          dispatch(async () => {
            try {
              await objRef?.webSocketClose?.(ws as never, code as never, reason as never);
            } catch {
              // the object may already be gone
            }
          });
        };
      },
      getWebSockets(tag?: string): HostSocket[] {
        const open = [...sockets].filter((s) => !s.closed);
        return tag === undefined ? open : open.filter((s) => s.tags.includes(tag));
      },
      // Hibernation API: the tags a socket was accepted with. Upstream v3.35
      // reads them back to tell share-link sockets (tagged with their expiry)
      // from the owner's untagged ones.
      getTags(ws: HostSocket): string[] {
        return [...ws.tags];
      },
    } as unknown as DurableObjectState;

    // Construction is synchronous: `blockConcurrencyWhile` calls inside the
    // constructor have already extended gate.tail by the time we store it.
    const obj = new this.ctor(ctx, this.options.env as never) as Instance["obj"];
    objRef = obj as Record<string, (...args: never[]) => unknown>;
    instance = {
      obj,
      mutex: new Mutex(),
      gate,
      checkpoint() {
        try {
          // Only safe when no write is in flight; the caller runs on the idle
          // timer, and SQLITE_BUSY here would just mean "next time".
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (err) {
          console.error(`[do] checkpoint failed for ${name}:`, err);
        }
      },
    };
    this.instances.set(name, instance);
    return instance;
  }

  private stubFor(name: string): unknown {    const instance = this.getOrCreate(name);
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
            instance.gate.tail.then(() =>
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

  /** TRUNCATE-checkpoint every object this process has open. SQLite reuses the
   *  WAL file instead of shrinking it, so an object that took a burst of writes
   *  keeps a multi-MB `-wal` beside a hundred-KB database until something forces
   *  a checkpoint. host/main.ts calls this on a timer. */
  checkpointAll(): void {
    for (const instance of this.instances.values()) instance.checkpoint();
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
