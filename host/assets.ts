/**
 * The ASSETS binding: static files from the SPA build (`dist/client`), with the
 * same single-page-application fallback wrangler.jsonc configures
 * (`not_found_handling: "single-page-application"`).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { HostI18n } from "./i18n";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

/** Types worth compressing. Everything already compressed on disk (woff2, png,
 *  avif, mp4) is left alone: re-encoding it costs CPU and grows the payload. */
const COMPRESSIBLE = new Set([
  ".html",
  ".js",
  ".mjs",
  ".css",
  ".json",
  ".webmanifest",
  ".txt",
  ".map",
  ".svg",
]);
const MIN_COMPRESS_BYTES = 1024;
/** Encoded bodies are held in memory (they are what every request serves).
 *  The whole client build is ~3 MB raw, so the cap only guards a rebuild
 *  that ships something huge. */
const ENCODED_CACHE_LIMIT = 32 * 1024 * 1024;

interface EncodedBody {
  br?: Uint8Array;
  gz?: Uint8Array;
  /** Uncompressed bytes; kept so identity clients don't re-read the disk. */
  raw: Uint8Array;
}

const encodedCache = new Map<
  string,
  { mtimeMs: number; size: number; body: EncodedBody }
>();
let encodedCacheBytes = 0;

/** `br` when the client takes it, else `gzip`, else nothing. brotli at quality 4
 *  is the NAS-friendly point: within ~5% of q11 on JS and ~10x faster. */
function encodeBody(raw: Uint8Array): EncodedBody {
  return {
    raw,
    br: brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    }),
    gz: gzipSync(raw, { level: 6 }),
  };
}

function encodedFor(file: string, stat: { mtimeMs: number; size: number }, raw: Uint8Array): EncodedBody {
  const hit = encodedCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.body;
  }
  const body = encodeBody(raw);
  const cost = (body.br?.byteLength ?? 0) + (body.gz?.byteLength ?? 0) + body.raw.byteLength;
  if (cost <= ENCODED_CACHE_LIMIT) {
    if (hit) encodedCacheBytes -= (hit.body.br?.byteLength ?? 0) + (hit.body.gz?.byteLength ?? 0) + hit.body.raw.byteLength;
    encodedCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, body });
    encodedCacheBytes += cost;
  }
  return body;
}

/**
 * Scripts the host attaches to every HTML response (no client rebuild). The
 * language overlay is one such script; device-side alignment is another.
 */
export interface AssetOverlays {
  /** Extra `<script src>` tags, in order, injected before `</head>`. */
  scripts: readonly string[];
}

function injectScripts(html: string, scripts: readonly string[]): string {
  if (!scripts.length) return html;
  const tags = scripts.map((src) => `<script src="${src}" defer></script>`).join("");
  return html.includes("</head>") ? html.replace("</head>", `${tags}</head>`) : tags + html;
}

export function createAssets(
  clientDir: string,
  i18n?: HostI18n | null,
  overlays?: AssetOverlays | null,
): {
  fetch(request: Request): Promise<Response>;
} {
  const root = resolve(clientDir);
  const extraScripts = overlays?.scripts ?? [];

  function fileFor(pathname: string): string | null {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    const candidate = resolve(join(root, normalize(decoded)));
    // Path traversal guard: never serve outside the build output.
    if (candidate !== root && !candidate.startsWith(root + sep)) return null;
    if (!existsSync(candidate)) return null;
    const stat = statSync(candidate);
    if (stat.isDirectory()) {
      const index = join(candidate, "index.html");
      return existsSync(index) ? index : null;
    }
    return candidate;
  }

  function serve(request: Request, file: string): Response {
    const ext = extname(file).toLowerCase();
    const type = CONTENT_TYPES[ext] ?? "application/octet-stream";
    const isHtml = type.startsWith("text/html");
    const headers: Record<string, string> = { "content-type": type };
    // The shell is the only place the overlay can attach: it is served from
    // disk on every navigation, so injection needs no client rebuild.
    if (isHtml) headers["cache-control"] = "no-cache";

    const stat = statSync(file);
    const accept = request.headers.get("accept-encoding") ?? "";
    // A Range response must be byte-exact, so never sit a content-encoding in
    // front of it.
    const wantsEncoding =
      request.headers.get("range") === null &&
      COMPRESSIBLE.has(ext) &&
      stat.size >= MIN_COMPRESS_BYTES;
    if (!wantsEncoding) {
      return new Response(Bun.file(file), { headers });
    }

    const injected = isHtml
      ? injectScripts(i18n ? i18n.inject(readFileSync(file, "utf8")) : readFileSync(file, "utf8"), extraScripts)
      : null;
    const raw = injected === null ? readFileSync(file) : new TextEncoder().encode(injected);
    // Injected HTML depends on the configured language and overlay set, not just the file.
    const cacheKey = isHtml ? `${file}|${i18n?.lang ?? ""}|${extraScripts.join(",")}` : file;
    const encoded = encodedFor(cacheKey, stat, raw);
    const br = /(^|,)\s*br\b/.test(accept);
    const gzip = /(^|,)\s*gzip\b/.test(accept);
    if (!br && !gzip) return new Response(encoded.raw, { headers });

    headers["content-encoding"] = br ? "br" : "gzip";
    headers["vary"] = "accept-encoding";
    return new Response((br ? encoded.br : encoded.gz)!, { headers });
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const localized = i18n?.fetch(url.pathname);
      if (localized) return localized;
      const direct = fileFor(url.pathname);
      if (direct) return serve(request, direct);

      // SPA fallback: routes like /$nodeId have no extension; hashed asset
      // requests that miss stay 404 (same as Workers Assets).
      if (!extname(url.pathname)) {
        const index = fileFor("/index.html");
        if (index) return serve(request, index);
      }
      return new Response("Not found", { status: 404 });
    },
  };
}
