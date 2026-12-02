/**
 * In-process stand-in for Cloudflare's WebSocket plumbing.
 *
 * The Worker never touches a real socket: the Durable Object builds a
 * `WebSocketPair`, hands one end back in a 101 `Response`, and keeps the other
 * with `ctx.acceptWebSocket()`. host/main.ts sees that 101, calls Bun's
 * `server.upgrade()` on the same HTTP request, and then pumps bytes between
 * Bun's socket and the end the Worker gave out. Everything the Worker can
 * observe (send/close/attachment) behaves per the Hibernation API, minus the
 * part that actually hibernates — an idle socket costs one object in a Map,
 * not a live coroutine.
 */

/** Either end of a pair. Direction is implicit: `send` reaches the peer. */
export class HostSocket {
  peer!: HostSocket;
  /** Set by `acceptWebSocket`; a socket the runtime owns, not the client. */
  accepted = false;
  closed = false;
  attachment: unknown = null;
  tags: string[] = [];
  /** Set by whoever holds this end (DO bridge or host/main.ts bridge). */
  onMessage: ((data: string | ArrayBuffer) => void) | null = null;
  onClose: ((code: number, reason: string) => void) | null = null;

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closed) {
      // workerd throws here too; workers/broadcastChange.ts relies on catching.
      throw new TypeError("WebSocket is already in CLOSING or CLOSED state");
    }
    this.peer.onMessage?.(toWire(data));
  }

  /** Hibernation API: the runtime owns delivery, so this is a no-op flag. */
  accept(): void {
    this.accepted = true;
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.peer.closed = true;
    this.peer.onClose?.(code, reason);
  }

  /** Host side only: the TCP connection dropped, tell the Worker's end. */
  hostClosed(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.peer.closed = true;
    this.peer.onClose?.(code, reason);
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

function toWire(data: string | ArrayBuffer | ArrayBufferView): string | ArrayBuffer {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return data;
  return data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as ArrayBuffer;
}

/** `new WebSocketPair()` — index 0 goes to the client, 1 stays in the DO. */
export function webSocketPair(): { 0: HostSocket; 1: HostSocket } {
  const client = new HostSocket();
  const server = new HostSocket();
  client.peer = server;
  server.peer = client;
  return { 0: client, 1: server };
}

let installed = false;

/**
 * Install the two globals the Worker source expects: `WebSocketPair`, and a
 * `Response` that remembers the `webSocket` init key. Bun's Response already
 * accepts status 101, but silently drops unknown init keys — so without this
 * the 101 would reach host/main.ts with no socket attached to it.
 */
export function installWebSocketGlobals(): void {
  if (installed) return;
  installed = true;
  const g = globalThis as Record<string, unknown>;
  g.WebSocketPair ??= webSocketPair;

  const NativeResponse = globalThis.Response;
  class HostResponse extends NativeResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
      super(body as never, init);
      if (init && "webSocket" in init) {
        Object.defineProperty(this, "webSocket", {
          value: init.webSocket,
          enumerable: true,
        });
      }
    }
  }
  g.Response = HostResponse;
}
