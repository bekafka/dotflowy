/**
 * Replacement for the `cloudflare:workers` module in the Bun host.
 *
 * The Worker source imports only `DurableObject` from that module
 * (worker/outline-do.ts, worker/retained-shard.ts). The bundler rewrites
 * `cloudflare:workers` to this file, so `class X extends DurableObject` keeps
 * working; everything else (ctx.storage, blockConcurrencyWhile, RPC stubs) is
 * supplied by host/durable.ts.
 *
 * Kept deliberately tiny and dependency-free: this is the seam where the rest
 * of the Worker believes it is running on workerd.
 */

export interface DurableObjectId {
  readonly name?: string;
  toString(): string;
  equals(other: DurableObjectId): boolean;
}

export interface DurableObjectStub {
  readonly id: DurableObjectId;
  readonly name?: string;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectState {
  readonly id: DurableObjectId;
  readonly storage: unknown;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  abort?(reason?: unknown): never;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
}

/**
 * Mirror of workerd's `DurableObject` base class. `Env` is a phantom type —
 * type parameters are erased, so this stays a plain JS class at runtime.
 */
export class DurableObject<Env = unknown> {
  protected ctx: DurableObjectState;
  protected env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
