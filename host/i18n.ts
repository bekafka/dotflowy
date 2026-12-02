/**
 * Plan B localization: inject an overlay script into the SPA shell and serve
 * its dictionary. No upstream file is touched, so `git diff upstream/main --
 * src worker` stays empty; delete the directory or unset HOST_LOCALE and the
 * app is back to English.
 *
 * Files (default dir `zh/`):
 *   dict.json   { lang, phrases: {"Sign in": "登录"}, patterns: [...] }
 *   overlay.js  DOM translation pass + MutationObserver
 *
 * Both are re-read when their mtime moves, so wording changes and overlay
 * fixes land on a running server (the page still needs a reload).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export interface HostI18n {
  lang: string;
  /** Serve `/__i18n/*` requests; null when the path is not ours. */
  fetch(pathname: string): Response | null;
  /** Rewrite the shell so the overlay loads before the app mounts. */
  inject(html: string): string;
}

function liveFile(file: string): () => string {
  let mtimeMs = -1;
  let body = "";
  return () => {
    const next = statSync(file).mtimeMs;
    if (next !== mtimeMs) {
      mtimeMs = next;
      body = readFileSync(file, "utf8");
    }
    return body;
  };
}

export function createI18n(dir: string, lang: string): HostI18n | null {
  const root = resolve(dir);
  const dictFile = join(root, "dict.json");
  const scriptFile = join(root, "overlay.js");
  if (!existsSync(dictFile) || !existsSync(scriptFile)) return null;

  const dict = liveFile(dictFile);
  const script = liveFile(scriptFile);
  const tag = `<script src="/__i18n/overlay.js" defer></script>`;

  return {
    lang,
    fetch(pathname) {
      const headers = { "cache-control": "no-cache" };
      if (pathname === "/__i18n/dict.json") {
        return new Response(dict(), {
          headers: { ...headers, "content-type": "application/json; charset=utf-8" },
        });
      }
      if (pathname === "/__i18n/overlay.js") {
        return new Response(script(), {
          headers: { ...headers, "content-type": "text/javascript; charset=utf-8" },
        });
      }
      return null;
    },
    inject(html) {
      const withLang = html.replace(/<html([^>]*?)\slang="[^"]*"/, `<html$1 lang="${lang}"`);
      // `defer` keeps the overlay from blocking parse; it runs before React
      // mounts, and the MutationObserver then covers everything React renders.
      return withLang.includes("</head>")
        ? withLang.replace("</head>", `${tag}</head>`)
        : `${tag}${withLang}`;
    },
  };
}
