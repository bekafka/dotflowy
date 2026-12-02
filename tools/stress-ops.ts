/**
 * P2 concurrency gate.
 *
 * Fires N op batches at one user's Durable Object at the same time and checks
 * that the serialized mailbox still gives every op its own sequence number and
 * that nothing is lost or double-applied.
 *
 *   BASE=http://127.0.0.1:8787 EMAIL=you@example.com PASSWORD=... bun tools/stress-ops.ts
 *   N=200 bun tools/stress-ops.ts
 *
 * Exits non-zero on the first broken invariant.
 */

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const N = Number(process.env.N ?? 100);
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const RUN = process.env.RUN ?? String(Date.now());

if (!EMAIL || !PASSWORD) {
  console.error("EMAIL and PASSWORD are required (a verified account)");
  process.exit(2);
}

let cookie = "";
let failed = 0;
function fail(msg: string) {
  failed++;
  console.error(`FAIL ${msg}`);
}

function node(i: number) {
  return {
    id: `st${RUN}-${i}`,
    parentId: null,
    prevSiblingId: null,
    text: `stress ${i}`,
    isTask: false,
    completed: false,
    collapsed: false,
    bookmarkedAt: null,
    locked: false,
    mirrorOf: null,
    createdAt: i,
    updatedAt: i,
    origin: null,
    kind: null,
  };
}

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      ...(cookie ? { cookie } : {}),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(",")[0].split(";")[0];
  const text = await res.text();
  return { status: res.status, text };
}

const signIn = await call("/api/auth/sign-in/email", {
  method: "POST",
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
if (signIn.status !== 200) {
  console.error(`sign-in failed: ${signIn.status} ${signIn.text.slice(0, 200)}`);
  process.exit(2);
}

const before = await call("/api/nodes");
if (before.status !== 200) {
  console.error(`GET /api/nodes failed: ${before.status}`);
  process.exit(2);
}

const started = performance.now();

// One batch per request, all in flight together: N requests contend for the
// same DO instance.
const results = await Promise.all(
  Array.from({ length: N }, async (_, i) => {
    const res = await call("/api/nodes", {
      method: "POST",
      body: JSON.stringify({
        ops: [{ op: "insert", value: node(i) }],
        clientId: `stress-${RUN}-${i}`,
      }),
    });
    return { i, ...res };
  }),
);

const seqs: number[] = [];
for (const r of results) {
  if (r.status !== 200) {
    fail(`insert ${r.i}: HTTP ${r.status} ${r.text.slice(0, 120)}`);
    continue;
  }
  const parsed = JSON.parse(r.text) as { seq?: number };
  if (typeof parsed.seq !== "number") fail(`insert ${r.i}: no seq in ${r.text}`);
  else seqs.push(parsed.seq);
}
const elapsed = Math.round(performance.now() - started);

if (seqs.length !== N) fail(`only ${seqs.length}/${N} inserts acknowledged`);
const uniqueSeqs = new Set(seqs);
if (uniqueSeqs.size !== seqs.length)
  fail(`duplicate seqs: ${seqs.length - uniqueSeqs.size} of ${seqs.length}`);
const sorted = [...uniqueSeqs].sort((a, b) => a - b);
for (let i = 1; i < sorted.length; i++) {
  if (sorted[i] !== sorted[i - 1] + 1)
    fail(`seq gap between ${sorted[i - 1]} and ${sorted[i]}`);
}

const after = await call("/api/nodes");
const nodes = JSON.parse(after.text) as { id: string; text: string }[];
const mine = nodes.filter((n) => n.id.startsWith(`st${RUN}-`));
if (mine.length !== N) fail(`${mine.length}/${N} nodes visible after the burst`);
const ids = new Set(mine.map((n) => n.id));
if (ids.size !== mine.length) fail(`duplicate node ids after the burst`);

// Deletes through the same contended path.
const del = await Promise.all(
  Array.from({ length: N }, async (_, i) => {
    const res = await call("/api/nodes", {
      method: "POST",
      body: JSON.stringify({
        ops: [{ op: "delete", key: `st${RUN}-${i}` }],
        clientId: `stress-del-${RUN}-${i}`,
      }),
    });
    return { i, ...res };
  }),
);
for (const r of del) if (r.status !== 200) fail(`delete ${r.i}: HTTP ${r.status}`);

const final = JSON.parse((await call("/api/nodes")).text) as { id: string }[];
const leftover = final.filter((n) => n.id.startsWith(`st${RUN}-`));
if (leftover.length !== 0) fail(`${leftover.length} nodes left after deletes`);

console.log(
  JSON.stringify(
    {
      n: N,
      inserts: seqs.length,
      uniqueSeqs: uniqueSeqs.size,
      seqRange: [sorted[0], sorted.at(-1)],
      visible: mine.length,
      leftover: leftover.length,
      ms: elapsed,
      requestsPerSecond: Math.round((N * 2 * 1000) / Math.max(elapsed, 1)),
      failed,
    },
    null,
    2,
  ),
);
process.exit(failed === 0 ? 0 : 1);
