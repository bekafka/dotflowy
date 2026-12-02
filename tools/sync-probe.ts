/**
 * P3 real-time gate.
 *
 * Two clients on one outline, the way two browser tabs behave: each opens
 * `/api/sync`, sends the `hello` handshake, gets a snapshot, then receives a
 * `change` frame for every write the other one makes. Also checks the reconnect
 * path (`hello {since}` -> `resume`) and that 20 simultaneous writes arrive as a
 * strictly increasing, gap-free sequence.
 *
 *   BASE=http://127.0.0.1:8787 EMAIL=you@example.com PASSWORD=... bun tools/sync-probe.ts
 *   N=20 bun tools/sync-probe.ts
 *
 * Exits non-zero on the first broken invariant. This is the headless stand-in
 * for "open two windows": fnOS has no browser, and the protocol is the same one
 * the client's Effect socket speaks (see src/data/realtime.ts).
 */

import { Schema } from "effect";

import { ServerMessageSchema } from "../src/data/wire-schema";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const WS_BASE = BASE.replace(/^http/, "ws");
const N = Number(process.env.N ?? 20);
const EMAIL = process.env.EMAIL;
const PASSWORD = process.env.PASSWORD;
const RUN = process.env.RUN ?? String(Date.now());
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 5000);

if (!EMAIL || !PASSWORD) {
  console.error("EMAIL and PASSWORD are required (a verified account)");
  process.exit(2);
}

let failed = 0;
function fail(msg: string) {
  failed++;
  console.error(`FAIL ${msg}`);
}

let cookie = "";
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
  return { status: res.status, text: await res.text() };
}

const signIn = await call("/api/auth/sign-in/email", {
  method: "POST",
  body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
});
if (signIn.status !== 200) {
  console.error(`sign-in failed: ${signIn.status} ${signIn.text.slice(0, 300)}`);
  process.exit(2);
}

/** A socket that queues frames and lets a test await the next matching one. */
class Client {
  ws: WebSocket;
  frames: any[] = [];
  /** Every inbound frame, after the client's own schema accepted it. */
  decoded = 0;
  private waiters: Array<(f: any | null) => void> = [];
  closed: { code: number; reason: string } | null = null;

  constructor() {
    this.ws = new WebSocket(`${WS_BASE}/api/sync`, {
      headers: { cookie },
    } as never);
    this.ws.addEventListener("message", (e) => {
      // Decode with the *client's* schema (src/data/wire-schema.ts), so a frame
      // this probe accepts is one the real browser client would also accept.
      const frame = Schema.decodeUnknownSync(ServerMessageSchema)(
        JSON.parse(String(e.data)),
      );
      this.decoded++;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.frames.push(frame);
    });
    this.ws.addEventListener("close", (e) => {
      this.closed = { code: (e as CloseEvent).code, reason: (e as CloseEvent).reason };
      while (this.waiters.length) this.waiters.shift()!(null);
    });
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("socket error")), {
        once: true,
      });
    });
  }

  send(frame: unknown) {
    this.ws.send(JSON.stringify(frame));
  }

  next(ms = TIMEOUT_MS): Promise<any> {
    const queued = this.frames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close() {
    try {
      this.ws.close(1000, "done");
    } catch {}
  }
}

function node(id: string, i: number) {
  return {
    id,
    parentId: null,
    prevSiblingId: null,
    text: `sync ${i}`,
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

async function insert(id: string, i: number) {
  return call("/api/nodes", {
    method: "POST",
    body: JSON.stringify({
      ops: [{ op: "insert", value: node(id, i) }],
      clientId: `sync-probe-${RUN}`,
    }),
  });
}

// 0. the upgrade is gated by the session: no cookie -> no socket.
const anon = new WebSocket(`${WS_BASE}/api/sync`);
const anonResult = await new Promise<string>((resolve) => {
  const timer = setTimeout(() => resolve("open"), 1500);
  anon.addEventListener("open", () => {
    // If it did open, it must not be able to complete a handshake.
    anon.send(JSON.stringify({ type: "hello", since: null, numbered: true }));
  });
  anon.addEventListener("message", () => {
    clearTimeout(timer);
    resolve("frame");
  });
  anon.addEventListener("error", () => {
    clearTimeout(timer);
    resolve("rejected");
  });
  anon.addEventListener("close", () => {
    clearTimeout(timer);
    resolve("closed");
  });
});
try {
  anon.close();
} catch {}
if (anonResult === "rejected" || anonResult === "closed")
  console.log(`PASS unauthenticated upgrade refused (${anonResult})`);
else fail(`unauthenticated upgrade was not refused (${anonResult})`);

// 1. connect + handshake -> snapshot, on both clients.
const a = new Client();
const b = new Client();
await Promise.all([a.opened(), b.opened()]);
for (const [name, c] of [
  ["A", a],
  ["B", b],
] as const) {
  c.send({ type: "hello", since: null, numbered: true });
  const first = await c.next();
  if (!first) fail(`${name}: no reply to hello`);
  else if (first.type !== "snapshot") fail(`${name}: first frame ${first.type}, want snapshot`);
  else if (!Array.isArray(first.nodes)) fail(`${name}: snapshot has no nodes[]`);
  else console.log(`PASS ${name}: snapshot (${first.nodes.length} nodes, seq ${first.seq})`);
}

// 2. one write -> both clients see the same change frame.
const id0 = `sy${RUN}-0`;
const t0 = performance.now();
const [w0, fa, fb] = await Promise.all([insert(id0, 0), a.next(), b.next()]);
const liveMs = performance.now() - t0;
if (w0.status !== 200) fail(`insert returned ${w0.status}: ${w0.text.slice(0, 200)}`);
if (!fa || fa.type !== "change") fail(`A: no change frame (${fa?.type ?? "timeout"})`);
if (!fb || fb.type !== "change") fail(`B: no change frame (${fb?.type ?? "timeout"})`);
if (fa && fb && fa.seq !== fb.seq) fail(`seq differs between clients: ${fa.seq} vs ${fb.seq}`);
const firstSeq: number = fa?.seq ?? -1;
if (liveMs > 1000) fail(`change took ${liveMs.toFixed(0)}ms to reach the other client`);
console.log(
  `PASS live change: seq ${firstSeq} delivered to both sockets in ${liveMs.toFixed(0)}ms ` +
    `(write + broadcast + decode)`,
);

// 3. 20 simultaneous writes -> one change frame each, strictly increasing, no gaps.
const started = performance.now();
const writes = Array.from({ length: N }, (_, i) => insert(`sy${RUN}-${i + 1}`, i + 1));
const results = await Promise.all(writes);
const bad = results.filter((r) => r.status !== 200);
if (bad.length) fail(`${bad.length}/${N} concurrent inserts failed`);

const seqs: number[] = [];
for (let i = 0; i < N; i++) {
  const frame = await b.next();
  if (!frame) {
    fail(`B: only ${seqs.length}/${N} change frames for ${N} writes`);
    break;
  }
  if (frame.type !== "change") fail(`B: frame ${frame.type} in the change stream`);
  seqs.push(frame.seq);
}
const ms = performance.now() - started;
const increasing = seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
const consecutive = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1);
if (seqs.length === N && increasing && consecutive)
  console.log(`PASS ${N} concurrent writes: seq ${seqs[0]}..${seqs[seqs.length - 1]}, no gaps (${ms.toFixed(0)}ms)`);
else if (seqs.length === N && !consecutive)
  fail(`seq gap: ${seqs.join(",")}`);
else if (seqs.length === N && !increasing)
  fail(`seq not increasing: ${seqs.join(",")}`);

// 4. reconnect with a cursor -> resume, not a full snapshot.
const cursor = seqs[Math.floor(seqs.length / 2)] ?? firstSeq;
const c = new Client();
await c.opened();
c.send({ type: "hello", since: cursor, numbered: true });
const resumed = await c.next();
if (!resumed) fail("C: no reply to hello {since}");
else if (resumed.type !== "resume") fail(`C: ${resumed.type}, want resume`);
else {
  const covered = (resumed.changes ?? []).map((ch: any) => ch.seq);
  const expected = seqs.filter((s) => s > cursor);
  const same = expected.every((s) => covered.includes(s));
  if (same) console.log(`PASS resume: since ${cursor} replay covers ${expected.length} missed changes`);
  else fail(`C: resume missing seqs ${expected.filter((s) => !covered.includes(s)).join(",")}`);
}

// 4b. writes made while a client is offline are replayed on reconnect.
const lastSeq = seqs[seqs.length - 1] ?? firstSeq;
c.close();
await Bun.sleep(100);
for (let i = 0; i < 3; i++) await insert(`sy${RUN}-late-${i}`, 100 + i);
const d = new Client();
await d.opened();
d.send({ type: "hello", since: lastSeq, numbered: true });
const caughtUp = await d.next();
if (!caughtUp) fail("D: no reply after reconnecting");
else if (caughtUp.type !== "resume") fail(`D: ${caughtUp.type}, want resume`);
else {
  const got = (caughtUp.changes ?? []).map((ch: any) => ch.seq);
  const want = [lastSeq + 1, lastSeq + 2, lastSeq + 3];
  if (want.every((s) => got.includes(s)))
    console.log(`PASS reconnect caught up on 3 offline writes (seq ${want[0]}..${want[2]})`);
  else fail(`D: replay ${got.join(",")} missing ${want.filter((s) => !got.includes(s)).join(",")}`);
}
d.close();

// 5. a closed socket must not take the object down with it.
await Bun.sleep(100);
const health = await call("/api/nodes");
if (health.status !== 200) fail(`/api/nodes after close: ${health.status}`);
else console.log("PASS object healthy after socket close");

a.close();
b.close();
await Bun.sleep(100);

// Leave the outline as we found it.
for (let i = 0; i <= N; i++) {
  await call("/api/nodes", {
    method: "POST",
    body: JSON.stringify({
      ops: [{ op: "delete", key: `sy${RUN}-${i}` }],
      clientId: `sync-probe-${RUN}`,
    }),
  });
}
for (let i = 0; i < 3; i++) {
  await call("/api/nodes", {
    method: "POST",
    body: JSON.stringify({
      ops: [{ op: "delete", key: `sy${RUN}-late-${i}` }],
      clientId: `sync-probe-${RUN}`,
    }),
  });
}

console.log(`frames accepted by the client schema: ${a.decoded + b.decoded + c.decoded}`);
console.log(failed ? `FAILURES: ${failed}` : "SYNC PROBE: ALL PASS");
process.exit(failed ? 1 : 0);
