/**
 * File-backed stand-in for the R2 bucket binding. Lives in its own module so
 * tools can exercise it without importing host/env.ts, which pulls in the
 * Durable Object classes and therefore `cloudflare:workers`.
 */

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

type Meta = Record<string, string>;
type PutValue =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | ReadableStream<Uint8Array>;

/** File-backed R2: enough of the API for backups, admin snapshot restore and
 *  (upstream v4.2+) private images and attachments. Custom metadata lives in a
 *  sibling `<root>.meta` tree so `list` never reports it as an object. */
export class R2BucketShim {
  constructor(private readonly root: string) {}

  private metaFor(key: string): string {
    return `${this.pathFor(key).replace(this.root, `${this.root}.meta`)}.json`;
  }

  private readMeta(key: string): Meta | undefined {
    try {
      return JSON.parse(readFileSync(this.metaFor(key), "utf8")) as Meta;
    } catch {
      return undefined;
    }
  }

  private pathFor(key: string): string {
    const safe = key
      .split("/")
      .map((part) => part.replaceAll("..", "_"))
      .join(sep);
    return join(this.root, safe);
  }

  async put(
    key: string,
    value: PutValue,
    options?: { customMetadata?: Meta },
  ): Promise<{ key: string; size: number; customMetadata?: Meta }> {
    const file = this.pathFor(key);
    mkdirSync(join(file, ".."), { recursive: true });
    const bytes =
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(await new Response(value).arrayBuffer());
    await Bun.write(file, bytes);
    const meta = this.metaFor(key);
    if (options?.customMetadata) {
      mkdirSync(join(meta, ".."), { recursive: true });
      writeFileSync(meta, JSON.stringify(options.customMetadata));
    } else rmSync(meta, { force: true });
    return {
      key,
      size: bytes.byteLength,
      customMetadata: options?.customMetadata,
    };
  }

  async get(key: string): Promise<R2ObjectBodyShim | null> {
    const file = this.pathFor(key);
    if (!statSync(file, { throwIfNoEntry: false })) return null;
    return new R2ObjectBodyShim(file, key, this.readMeta(key));
  }

  async head(key: string): Promise<{
    key: string;
    size: number;
    uploaded: Date;
    customMetadata?: Meta;
  } | null> {
    const file = this.pathFor(key);
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat
      ? {
          key,
          size: stat.size,
          uploaded: stat.mtime,
          customMetadata: this.readMeta(key),
        }
      : null;
  }

  /** workerd's delete takes one key or many (worker/backup.ts
   *  deleteOutlineBackups deletes a whole page at once). */
  async delete(key: string | string[]): Promise<void> {
    const keys = Array.isArray(key) ? key : [key];
    await Promise.all(
      keys.map((one) => {
        rmSync(this.metaFor(one), { force: true });
        return Bun.file(this.pathFor(one))
          .delete()
          .catch(() => {});
      }),
    );
  }

  async list(options?: {
    prefix?: string;
    cursor?: string;
    include?: string[];
  }): Promise<{
    objects: {
      key: string;
      size: number;
      uploaded: Date;
      customMetadata?: Meta;
    }[];
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options?.prefix ?? "";
    const withMeta = options?.include?.includes("customMetadata") ?? false;
    const objects: {
      key: string;
      size: number;
      uploaded: Date;
      customMetadata?: Meta;
    }[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else {
          const key = relative(this.root, full).split(sep).join("/");
          if (!key.startsWith(prefix)) continue;
          const stat = statSync(full);
          objects.push({
            key,
            size: stat.size,
            uploaded: stat.mtime,
            ...(withMeta ? { customMetadata: this.readMeta(key) } : {}),
          });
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
    readonly customMetadata?: Meta,
  ) {
    this.uploaded = statSync(file).mtime;
  }

  get size(): number {
    return statSync(this.file).size;
  }

  get body(): ReadableStream<Uint8Array> {
    return Bun.file(this.file).stream();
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
