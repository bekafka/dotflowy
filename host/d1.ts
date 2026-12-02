/**
 * D1 shim on bun:sqlite.
 *
 * Implements the subset of the D1 API this Worker actually uses: prepare /
 * bind / first / all / run / raw, plus batch and exec. Anything else is left
 * undefined on purpose — see the "no createSession" note in cf-workers.ts:
 * better-auth switches to its node:sqlite code path when the db object carries
 * a `createSession` method, and we want the Kysely/D1 path.
 */

import { Database } from "bun:sqlite";

type Bindable = string | number | bigint | boolean | null | Uint8Array;

export interface D1Meta {
  changes: number;
  last_row_id: number;
  duration: number;
  rows_read: number;
  rows_written: number;
  changed_db: boolean;
  size_after: number;
}

export interface D1Result<T = unknown> {
  results: T[];
  success: true;
  meta: D1Meta;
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
  // D1 rejects un-bindable values; surfacing that beats silently stringifying.
  throw new TypeError(`D1 shim: unsupported bind value ${typeof value}`);
}

function meta(changes: number, lastRowId: number): D1Meta {
  return {
    changes,
    last_row_id: Number(lastRowId),
    duration: 0,
    rows_read: 0,
    rows_written: changes,
    changed_db: changes > 0,
    size_after: 0,
  };
}

export class D1Statement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly params: Bindable[] = [],
  ) {}

  bind(...values: unknown[]): D1Statement {
    // D1 accepts either positional args or one array of them.
    const flat =
      values.length === 1 && Array.isArray(values[0])
        ? (values[0] as unknown[])
        : values;
    return new D1Statement(this.db, this.sql, flat.map(bindable));
  }

  /** Runs the statement and returns every row (D1's `all()` executes writes). */
  private rows(): Record<string, unknown>[] {
    try {
      return this.db.prepare(this.sql).all(...(this.params as never[])) as Record<
        string,
        unknown
      >[];
    } catch (err) {
      throw new Error(
        `D1 shim: ${(err as Error).message}\n--- sql ---\n${this.sql}`,
      );
    }
  }

  async first<T = Record<string, unknown>>(
    column?: string,
  ): Promise<T | null> {
    const rows = this.rows();
    const row = rows[0];
    if (row === undefined) return null;
    return (column === undefined ? row : row[column]) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.allSync<T>();
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.runSync<T>();
  }

  private allSync<T>(): D1Result<T> {
    return { results: this.rows() as T[], success: true, meta: meta(0, 0) };
  }

  private runSync<T>(): D1Result<T> {
    const result = this.db.prepare(this.sql).run(...(this.params as never[]));
    return {
      results: [] as T[],
      success: true,
      meta: meta(result.changes, result.lastInsertRowid as number),
    };
  }

  async raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Promise<T[]> {
    const rows = this.rows();
    const out = rows.map((row) => Object.values(row) as unknown) as T[];
    if (options?.columnNames) {
      const names = (Object.keys(rows[0] ?? {}) as unknown) as T;
      return [names, ...out];
    }
    return out;
  }

  /**
   * `all()` when the statement returns rows, `run()` otherwise. D1's `batch()`
   * gives back rows for SELECT/PRAGMA too — better-auth's D1 introspector calls
   * `batch([prepare("SELECT * FROM pragma_table_info(?)")])` and reads
   * `.results`, so batch must NOT use run() blindly.
   */
  executeSync<T = Record<string, unknown>>(): D1Result<T> {
    return /^\s*(?:select|pragma|with|explain|values)\b/i.test(this.sql)
      ? this.allSync<T>()
      : this.runSync<T>();
  }
}

export class D1DatabaseShim {
  // NOT named `db`: better-auth's createKyselyAdapter treats any object with an
  // own `db` property as a `{ db, type }` wrapper and would hand the raw bun
  // Database to Kysely (db.selectFrom is then undefined).
  constructor(private readonly conn: Database) {}

  prepare(sql: string): D1Statement {
    return new D1Statement(this.conn, sql);
  }

  async batch<T = Record<string, unknown>>(
    statements: D1Statement[],
  ): Promise<D1Result<T>[]> {
    // Must stay synchronous: bun's transaction() wrapper mangles promise
    // return values (it hands back `{}` per entry), and D1's batch is atomic.
    const run = this.conn.transaction(() =>
      statements.map((stmt) => stmt.executeSync<T>()),
    );
    return run() as D1Result<T>[];
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const result = this.conn.exec(sql) as { changes?: number } | null;
    return { count: result?.changes ?? 0, duration: 0 };
  }

  // Deliberately absent: createSession / withSession. See cf-workers.ts.
}
