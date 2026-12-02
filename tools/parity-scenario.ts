/**
 * Runs one fixed HTTP scenario against a Dotflowy server and prints the
 * responses as JSON. Rendered through the same normalizer in both runs, the
 * output is what `tools/parity.sh` diffs to prove the self-hosted host and the
 * workerd reference answer identically.
 *
 *   BASE=http://localhost:8788 MODE=signup EMAIL=... PASSWORD=... INVITE=... \
 *     bun tools/parity-scenario.ts
 *
 * MODE=signup: account creation only (each runtime verifies the address in its
 * own database afterwards, exactly as a person clicking the email would).
 * MODE=main:   sign-in and the whole read/write/capture/delete sequence.
 */
const BASE = process.env.BASE;
const MODE = process.env.MODE ?? "main";
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD ?? "Passw0rd!parity-long";
const INVITE = process.env.INVITE ?? "";

if (!BASE || !EMAIL) {
  console.error("BASE and EMAIL are required");
  process.exit(2);
}

const cookies = new Map<string, string>();
const steps: Array<{ step: string; status: number; body: unknown }> = [];

function cookieHeader(): string {
  return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
}

function absorb(response: Response): void {
  const raw = response.headers.getSetCookie?.() ?? [];
  for (const line of raw) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    if (index > 0) cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1));
  }
}

async function call(
  step: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cookies.size ? { cookie: cookieHeader() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  absorb(response);
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // html/plain bodies stay text
  }
  steps.push({ step, status: response.status, body: parsed });
  return parsed;
}

const T = 1_760_000_000_000;
const node = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
  id,
  parentId: null,
  prevSiblingId: null,
  text,
  isTask: false,
  completed: false,
  collapsed: false,
  bookmarkedAt: null,
  locked: false,
  mirrorOf: null,
  createdAt: T,
  updatedAt: T,
  origin: null,
  kind: null,
  ...extra,
});

if (MODE === "signup") {
  await call("signup", "POST", "/api/auth/sign-up/email", {
    email: EMAIL,
    password: PASSWORD,
    name: "Parity Probe",
    inviteCode: INVITE,
  });
} else {
  await call("auth-config", "GET", "/api/auth-config");
  await call("signin", "POST", "/api/auth/sign-in/email", {
    email: EMAIL,
    password: PASSWORD,
  });
  await call("nodes-empty", "GET", "/api/nodes");
  await call("insert-a", "POST", "/api/nodes", {
    ops: [{ op: "insert", value: node("parity-a", "alpha") }],
    clientId: "parity",
  });
  await call("insert-b", "POST", "/api/nodes", {
    ops: [
      {
        op: "insert",
        value: node("parity-b", "beta", { parentId: "parity-a" }),
      },
    ],
    clientId: "parity",
  });
  await call("patch-a", "POST", "/api/nodes", {
    updates: [{ id: "parity-a", changes: { text: "alpha patched" } }],
    clientId: "parity",
  });
  await call("nodes-after-patch", "GET", "/api/nodes");
  await call("week-start", "POST", "/api/daily/week-start", {
    operation: "set",
    weekStart: "monday",
  });
  await call("capture", "POST", "/api/capture", {
    attemptId: "11111111-2222-4333-8444-555555555555",
    date: "2026-12-02",
    text: "parity capture",
  });
  await call("nodes-after-capture", "GET", "/api/nodes");
  await call("delete-b", "DELETE", "/api/nodes", {
    ids: ["parity-b"],
    clientId: "parity",
  });
  await call("nodes-final", "GET", "/api/nodes");
}

const uuid =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** better-auth ids and session tokens are 32 random alphanumerics. */
const randomId = /\b[A-Za-z0-9]{32}\b/g;
const isoDate = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
const epoch = /\b1[6-9]\d{11}\b/g;

function normalize(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replaceAll(BASE!, "<origin>")
      .replaceAll(EMAIL!, "<email>")
      .replace(uuid, "<uuid>")
      .replace(randomId, "<id>")
      .replace(isoDate, "<iso>")
      .replace(epoch, "<ts>");
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = normalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

console.log(JSON.stringify(steps.map((s) => ({
  step: s.step,
  status: s.status,
  body: normalize(s.body),
})), null, 2));
