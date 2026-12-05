import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import { DEFAULT_RPC_TIMEOUT_MS, EXTENSION_VERSION } from "../shared/constants";
import {
  type BrowserInstanceInfo,
  type BrowserMeta,
  NdjsonDecoder,
  type RpcRequest,
  type RpcResponse,
  type WireMessage,
  encodeNdjson,
} from "../shared/protocol";
import { listActionDescriptors, runConfiguredAction, runHostNotification } from "./actions";

interface SocketClientData {
  decoder: NdjsonDecoder;
}

interface PendingExtensionCall {
  resolve: (res: RpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface NativeBridgeHostOptions {
  socketDir: string;
  pid?: number;
  actionsConfigPath?: string;
  sendNative: (msg: WireMessage) => void;
  defaultTimeoutMs?: number;
}

export class NativeBridgeHost {
  readonly socketPath: string;
  private readonly pid: number;
  private readonly actionsConfigPath?: string;
  private readonly sendNative: (msg: WireMessage) => void;
  private readonly defaultTimeoutMs: number;
  private readonly connectedAt = Date.now();
  private readonly pending = new Map<string, PendingExtensionCall>();
  private listener: UnixSocketListener<SocketClientData> | null = null;
  private reqSeq = 0;

  private meta: BrowserMeta = {
    browser: "unknown",
    browserName: "Browser",
    version: "",
    extensionVersion: EXTENSION_VERSION,
    features: [],
  };
  private focused = false;
  private lastFocusedAt = Date.now();

  constructor(options: NativeBridgeHostOptions) {
    this.pid = options.pid ?? process.pid;
    this.actionsConfigPath = options.actionsConfigPath;
    this.sendNative = options.sendNative;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    mkdirSync(options.socketDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(options.socketDir, 0o700);
    } catch {
      // Best-effort permissions tightening.
    }
    this.socketPath = path.join(options.socketDir, `bridge-${this.pid}.sock`);
  }

  getInstanceInfo(): BrowserInstanceInfo {
    return {
      ...this.meta,
      pid: this.pid,
      socketPath: this.socketPath,
      focused: this.focused,
      lastFocusedAt: this.lastFocusedAt,
      connectedAt: this.connectedAt,
    };
  }

  start(): void {
    if (this.listener) return;
    try {
      unlinkSync(this.socketPath);
    } catch {
      // No stale socket at this PID path.
    }

    const host = this;
    this.listener = Bun.listen<SocketClientData>({
      unix: this.socketPath,
      socket: {
        open(socket) {
          socket.data = { decoder: new NdjsonDecoder() };
        },
        data(socket, data) {
          let messages: unknown[];
          try {
            messages = socket.data.decoder.push(data);
          } catch (err) {
            const resp: RpcResponse = {
              type: "response",
              id: "",
              ok: false,
              error: {
                code: "PARSE_ERROR",
                message: err instanceof Error ? err.message : String(err),
              },
            };
            socket.write(encodeNdjson(resp));
            return;
          }
          for (const msg of messages) {
            void host.handleSocketMessage(socket, msg);
          }
        },
        error(_socket, _err) {
          // Client disconnected abruptly; ignore.
        },
      },
    });

    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // Best-effort permissions tightening.
    }
  }

  stop(): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.resolve({
        type: "response",
        id,
        ok: false,
        error: { code: "HOST_SHUTDOWN", message: "Native bridge host is shutting down." },
      });
      this.pending.delete(id);
    }

    if (this.listener) {
      this.listener.stop(true);
      this.listener = null;
    }

    try {
      unlinkSync(this.socketPath);
    } catch {
      // Socket already removed.
    }
  }

  async handleNativeMessage(raw: unknown): Promise<void> {
    const msg = raw as WireMessage;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "event") {
      if (msg.event === "hello") {
        this.meta = msg.meta;
        this.focused = msg.focused;
        this.lastFocusedAt = msg.lastFocusedAt;
      } else if (msg.event === "focus") {
        this.focused = msg.focused;
        this.lastFocusedAt = msg.lastFocusedAt;
      }
      return;
    }

    if (msg.type === "response" && typeof msg.id === "string") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      pending.resolve(msg);
      return;
    }

    if (msg.type === "request" && typeof msg.id === "string" && typeof msg.method === "string") {
      const response = await this.handleExtensionRequest(msg);
      this.sendNative(response);
    }
  }

  private async handleExtensionRequest(req: RpcRequest): Promise<RpcResponse> {
    if (req.method === "actions.list") {
      return {
        type: "response",
        id: req.id,
        ok: true,
        result: {
          actions: listActionDescriptors(this.actionsConfigPath),
        },
      };
    }

    if (req.method === "host.notify") {
      const summary = typeof req.params?.summary === "string" ? req.params.summary.trim() : "";
      if (!summary) {
        return {
          type: "response",
          id: req.id,
          ok: false,
          error: { code: "INVALID_PARAMS", message: "summary is required." },
        };
      }
      const res = await runHostNotification(
        {
          summary,
          body: typeof req.params?.body === "string" ? req.params.body : undefined,
          urgency: typeof req.params?.urgency === "string" ? req.params.urgency : undefined,
          timeoutMs: typeof req.params?.timeoutMs === "number" ? req.params.timeoutMs : undefined,
          syncTag: typeof req.params?.syncTag === "string" ? req.params.syncTag : undefined,
          transient: Boolean(req.params?.transient),
        },
        this.actionsConfigPath,
      );
      return {
        type: "response",
        id: req.id,
        ok: true,
        result: res,
      };
    }

    if (req.method === "actions.run") {
      const actionId = typeof req.params?.actionId === "string" ? req.params.actionId.trim() : "";
      if (!actionId) {
        return {
          type: "response",
          id: req.id,
          ok: false,
          error: { code: "INVALID_PARAMS", message: "actionId is required." },
        };
      }
      const result = await runConfiguredAction(
        actionId,
        req.params?.payload,
        this.actionsConfigPath,
      );
      return {
        type: "response",
        id: req.id,
        ok: true,
        result,
      };
    }

    return {
      type: "response",
      id: req.id,
      ok: false,
      error: {
        code: "METHOD_NOT_FOUND",
        message: `Unknown host RPC method: ${req.method}`,
      },
    };
  }

  private async handleSocketMessage(socket: Socket<SocketClientData>, raw: unknown): Promise<void> {
    const req = raw as RpcRequest;
    if (!req || req.type !== "request" || typeof req.id !== "string" || typeof req.method !== "string") {
      socket.write(
        encodeNdjson({
          type: "response",
          id: typeof req?.id === "string" ? req.id : "",
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Expected RpcRequest object." },
        } satisfies RpcResponse),
      );
      return;
    }

    if (req.method === "host.info") {
      socket.write(
        encodeNdjson({
          type: "response",
          id: req.id,
          ok: true,
          result: this.getInstanceInfo(),
        } satisfies RpcResponse),
      );
      return;
    }

    // Forward RPC to the connected browser extension with an internal unique ID.
    const timeoutMs =
      typeof req.params?.timeoutMs === "number" && req.params.timeoutMs > 0
        ? Math.min(180_000, req.params.timeoutMs + 5000)
        : this.defaultTimeoutMs;

    const fwdId = `host-${this.pid}-${++this.reqSeq}`;
    const extResponse = await new Promise<RpcResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(fwdId);
        resolve({
          type: "response",
          id: fwdId,
          ok: false,
          error: {
            code: "TIMEOUT",
            message: `Timed out waiting for browser extension response to '${req.method}'.`,
          },
        });
      }, timeoutMs);

      this.pending.set(fwdId, { resolve, timer });
      try {
        this.sendNative({
          type: "request",
          id: fwdId,
          method: req.method,
          params: req.params,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(fwdId);
        resolve({
          type: "response",
          id: fwdId,
          ok: false,
          error: {
            code: "NATIVE_WRITE_FAILED",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
    });

    const clientResponse: RpcResponse = extResponse.ok
      ? { type: "response", id: req.id, ok: true, result: extResponse.result }
      : { type: "response", id: req.id, ok: false, error: extResponse.error };

    try {
      socket.write(encodeNdjson(clientResponse));
    } catch {
      // Client closed socket before response arrived.
    }
  }
}
