/**
 * Host configuration: everything the Bun process reads from its environment
 * (`.env.local` is auto-loaded by Bun) before a single request is served.
 */

import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface HostConfig {
  /** Where `migrations/`, `dist/client` and (by default) `data/` live. */
  root: string;
  dataDir: string;
  hostname: string;
  port: number;
  tls?: { certFile: string; keyFile: string };
  clientDir: string;
  /** Plan-B localization: overlay directory + the lang attribute to advertise. */
  locale?: { dir: string; lang: string };
  /** Device-side bullet alignment overlay (default on; `HOST_DOT_ALIGN=0` off). */
  dotAlign: boolean;
  /** Todo checkbox in the bullet's slot (default on; `HOST_TODO_GUTTER=0` off). */
  todoGutter: boolean;
  /** Environment variables handed to the Worker as plain strings. */
  vars: Record<string, string>;
}

const VARS = [
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_TRUSTED_ORIGINS",
  "SIGNUP_OPEN",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "SENTRY_DSN",
  "WELCOME_EMAIL_SINCE",
  "ADMIN_USER_IDS",
  "ADMIN_EMAILS",
  "OWNER_USER_ID",
  "APP_OWNER",
  "AMP_FEEDBACK_USER_ID",
  "AMP_FEEDBACK_CLIENT_ID",
  "FEEDBACK_NOTIFICATION_EMAIL",
  "FEEDBACK_REPLY_MODE",
  "RECONNECT_NOTICE_TOKEN",
  "RECOVERY_MODE",
  "NODE_HISTORY_USER_ID",
  "LOCAL_TEXT_USER_ID",
] as const;

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function abs(path: string, base: string): string {
  return isAbsolute(path) ? path : resolve(base, path);
}

/** The checkout root. `import.meta.dir` is the *bundle's* directory once
 *  `bun host/build.ts` has run, so the default is the working directory the
 *  host is started from (scripts always cd to the repo root), with an explicit
 *  override for anything that needs to differ. */
export function loadConfig(
  root = process.env.DOTFLOWY_ROOT ?? process.cwd(),
): HostConfig {
  const env = process.env;
  const dataDir = abs(env.DATA_DIR ?? "data", root);
  const certFile = abs(env.TLS_CERT ?? "certs/cert.pem", root);
  const keyFile = abs(env.TLS_KEY ?? "certs/key.pem", root);

  const vars: Record<string, string> = {};
  for (const key of VARS) {
    const value = env[key];
    // Empty values are passed through: Cloudflare hands the Worker "" for a
    // var set to an empty string, and the app distinguishes that from absent
    // (e.g. /api/auth-config reports turnstileSiteKey: "" vs null).
    if (value !== undefined) vars[key] = value;
  }

  const port = Number(env.PORT ?? 8787);

  // isFile, not just exists: a *directory* named like a cert would otherwise
  // reach Bun.serve, which fails with an opaque `EISDIR: illegal operation on a
  // directory, read`.
  const tls =
    isFile(certFile) && isFile(keyFile) ? { certFile, keyFile } : undefined;

  // BETTER_AUTH_URL is the *public* origin. A checkout's .env.local pins the
  // port it was set up on; when someone moves the server with PORT=..., OAuth
  // discovery keeps advertising the old port and the CLI refuses to log in
  // ("OAuth endpoint does not belong to the selected server"). Rewrite only the
  // loopback case — a real domain behind a proxy is deliberately left alone.
  const authUrl = vars.BETTER_AUTH_URL;
  if (authUrl) {
    try {
      const url = new URL(authUrl);
      const loopback =
        url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "[::1]";
      const advertised = Number(
        url.port || (url.protocol === "https:" ? 443 : 80),
      );
      if (loopback && advertised !== port) {
        url.port = String(port);
        vars.BETTER_AUTH_URL = url.origin;
        console.log(
          `[dotflowy] BETTER_AUTH_URL advertised as ${url.origin} (PORT=${port})`,
        );
      }
    } catch {
      // Malformed: hand it to the Worker as-is and let it complain.
    }
  }

  // HOST_LOCALE turns the DOM overlay on (e.g. HOST_LOCALE=zh-CN). The
  // dictionary lives outside `src/` on purpose: upstream stays untouched.
  const locale = env.HOST_LOCALE
    ? { dir: abs(env.HOST_LOCALE_DIR ?? "zh", root), lang: env.HOST_LOCALE }
    : undefined;

  return {
    root,
    dataDir,
    hostname: env.HOST ?? "0.0.0.0",
    port,
    tls,
    clientDir: abs(env.CLIENT_DIR ?? "dist/client", root),
    locale,
    // On unless explicitly disabled: the offset it corrects is invisible to us
    // (Android/iOS font metrics) and measurable only on the device.
    dotAlign: env.HOST_DOT_ALIGN !== "0",
    // Presentation only, so it is on for everyone who has not opted out.
    todoGutter: env.HOST_TODO_GUTTER !== "0",
    vars,
  };
}
