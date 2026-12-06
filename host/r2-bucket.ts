/**
 * File-backed stand-in for the R2 bucket binding. Lives in its own module so
 * tools can exercise it without importing host/env.ts, which pulls in the
 * Durable Object classes and therefore `cloudflare:workers`.
 */

import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** File-backed R2: enough of the API for backups and admin snapshot restore. */
export class R2BucketShim {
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

export class R2ObjectBodyShim {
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
