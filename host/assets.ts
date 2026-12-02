/**
 * The ASSETS binding: static files from the SPA build (`dist/client`), with the
 * same single-page-application fallback wrangler.jsonc configures
 * (`not_found_handling: "single-page-application"`).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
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

export function createAssets(
  clientDir: string,
  i18n?: HostI18n | null,
): {
  fetch(request: Request): Promise<Response>;
} {
  const root = resolve(clientDir);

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

  function serve(file: string): Response {
    const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    // The shell is the only place the overlay can attach: it is served from
    // disk on every navigation, so injection needs no client rebuild.
    if (i18n && type.startsWith("text/html")) {
      return new Response(i18n.inject(readFileSync(file, "utf8")), {
        headers: { "content-type": type, "cache-control": "no-cache" },
      });
    }
    return new Response(Bun.file(file), {
      headers: { "content-type": type },
    });
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const localized = i18n?.fetch(url.pathname);
      if (localized) return localized;
      const direct = fileFor(url.pathname);
      if (direct) return serve(direct);

      // SPA fallback: routes like /$nodeId have no extension; hashed asset
      // requests that miss stay 404 (same as Workers Assets).
      if (!extname(url.pathname)) {
        const index = fileFor("/index.html");
        if (index) return serve(index);
      }
      return new Response("Not found", { status: 404 });
    },
  };
}
