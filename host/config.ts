/**
 * Host configuration: everything the Bun process reads from its environment
 * (`.env.local` is auto-loaded by Bun) before a single request is served.
 */

import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface HostConfig {
  dataDir: string;
  hostname: string;
  port: number;
  tls?: { certFile: string; keyFile: string };
  clientDir: string;
  /** Environment variables handed to the Worker as plain strings. */
  vars: Record<string, string>;
}

const VARS = [
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_TRUSTED_ORIGINS",
  "INVITE_CODES",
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
] as const;

function abs(path: string, base: string): string {
  return isAbsolute(path) ? path : resolve(base, path);
}

export function loadConfig(root = resolve(import.meta.dir, "..")): HostConfig {
  const env = process.env;
  const dataDir = abs(env.DATA_DIR ?? "data", root);
  const certFile = abs(env.TLS_CERT ?? "certs/cert.pem", root);
  const keyFile = abs(env.TLS_KEY ?? "certs/key.pem", root);

  const vars: Record<string, string> = {};
  for (const key of VARS) {
    const value = env[key];
    if (value !== undefined && value !== "") vars[key] = value;
  }

  const tls =
    existsSync(certFile) && existsSync(keyFile)
      ? { certFile, keyFile }
      : undefined;

  return {
    dataDir,
    hostname: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? 8787),
    tls,
    clientDir: abs(env.CLIENT_DIR ?? "dist/client", root),
    vars,
  };
}
