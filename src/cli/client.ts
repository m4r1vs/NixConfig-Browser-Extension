import { existsSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DEFAULT_RPC_TIMEOUT_MS } from "../shared/constants";
import { resolveBridgeDir } from "../shared/paths";
import {
  type BrowserInstanceInfo,
  NdjsonDecoder,
  type ParsedTabRef,
  type RpcRequest,
  type RpcResponse,
  encodeNdjson,
  parseTabRef,
  selectTargetBrowser,
} from "../shared/protocol";

export { parseTabRef, type ParsedTabRef };

export class BridgeClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export async function callSocketRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<unknown> {
  const reqId = `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const req: RpcRequest = { type: "request", id: reqId, method, params };

  return new Promise((resolve, reject) => {
    let settled = false;
    const decoder = new NdjsonDecoder();

    const finish = (err: Error | null, value?: unknown, sock?: { end: () => void }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock?.end();
      } catch {
        // Ignore socket teardown errors.
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new BridgeClientError("TIMEOUT", `Timed out calling ${method} on ${socketPath}`));
    }, timeoutMs);

    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.write(encodeNdjson(req));
        },
        data(socket, chunk) {
          let messages: unknown[];
          try {
            messages = decoder.push(chunk);
          } catch (err) {
            finish(
              new BridgeClientError(
                "PARSE_ERROR",
                err instanceof Error ? err.message : String(err),
              ),
              undefined,
              socket,
            );
            return;
          }
          for (const raw of messages) {
            const msg = raw as RpcResponse;
            if (msg?.type === "response" && msg.id === reqId) {
              if (msg.ok) {
                finish(null, msg.result, socket);
              } else {
                finish(
                  new BridgeClientError(
                    msg.error?.code || "RPC_ERROR",
                    msg.error?.message || `RPC ${method} failed`,
                  ),
                  undefined,
                  socket,
                );
              }
              return;
            }
          }
        },
        close(socket) {
          finish(
            new BridgeClientError("CLOSED", `Bridge socket closed before replying to ${method}`),
            undefined,
            socket,
          );
        },
        error(socket, err) {
          finish(
            new BridgeClientError("SOCKET_ERROR", err.message || "Socket error"),
            undefined,
            socket,
          );
        },
        connectError(_socket, err) {
          finish(new BridgeClientError("CONNECT_ERROR", err.message || "Failed to connect"));
        },
      },
    }).catch((err) => {
      finish(
        new BridgeClientError(
          "CONNECT_ERROR",
          err instanceof Error ? err.message : String(err),
        ),
      );
    });
  });
}

export async function discoverBrowsers(
  bridgeDir: string = resolveBridgeDir(),
  pruneStale: boolean = true,
): Promise<BrowserInstanceInfo[]> {
  if (!existsSync(bridgeDir)) return [];

  const entries = readdirSync(bridgeDir).filter((name) => name.endsWith(".sock"));
  const probes = await Promise.all(
    entries.map(async (name): Promise<BrowserInstanceInfo | null> => {
      const sockPath = path.join(bridgeDir, name);
      try {
        const info = (await callSocketRpc(sockPath, "host.info", {}, 1500)) as BrowserInstanceInfo;
        if (info && typeof info.pid === "number") {
          return { ...info, socketPath: sockPath };
        }
        return null;
      } catch (err) {
        if (pruneStale && err instanceof BridgeClientError && err.code === "CONNECT_ERROR") {
          try {
            unlinkSync(sockPath);
          } catch {
            // Ignore race if already unlinked.
          }
        }
        return null;
      }
    }),
  );

  return probes.filter((item): item is BrowserInstanceInfo => item !== null);
}

export async function callActiveBrowser(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    browser?: string;
    bridgeDir?: string;
    timeoutMs?: number;
  } = {},
): Promise<{ target: BrowserInstanceInfo; result: unknown }> {
  const instances = await discoverBrowsers(options.bridgeDir);
  const target = selectTargetBrowser(instances, options.browser);
  if (!target) {
    if (options.browser && instances.length > 0) {
      const avail = instances.map((i) => i.browser).join(", ");
      throw new BridgeClientError(
        "BROWSER_NOT_FOUND",
        `No connected '${options.browser}' browser found (connected: ${avail}).`,
      );
    }
    throw new BridgeClientError(
      "NO_BRIDGE",
      "No running browser with the NixOS Integration extension is connected.",
    );
  }

  const result = await callSocketRpc(
    target.socketPath,
    method,
    params,
    options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
  );
  return { target, result };
}

export type BrowserCallOutcome =
  | { target: BrowserInstanceInfo; ok: true; result: unknown }
  | { target: BrowserInstanceInfo; ok: false; error: BridgeClientError };

export async function callAllBrowsers(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    browser?: string;
    bridgeDir?: string;
    timeoutMs?: number;
  } = {},
): Promise<BrowserCallOutcome[]> {
  const instances = await discoverBrowsers(options.bridgeDir);
  let targets = instances;
  if (options.browser) {
    const wanted = options.browser.trim().toLowerCase();
    targets = instances.filter(
      (i) => i.browser.toLowerCase() === wanted || i.browserName.toLowerCase().includes(wanted),
    );
    if (targets.length === 0 && instances.length > 0) {
      const avail = instances.map((i) => i.browser).join(", ");
      throw new BridgeClientError(
        "BROWSER_NOT_FOUND",
        `No connected '${options.browser}' browser found (connected: ${avail}).`,
      );
    }
  }

  if (targets.length === 0) {
    throw new BridgeClientError(
      "NO_BRIDGE",
      "No running browser with the NixOS Integration extension is connected.",
    );
  }

  targets.sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.lastFocusedAt !== b.lastFocusedAt) return b.lastFocusedAt - a.lastFocusedAt;
    return a.pid - b.pid;
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return Promise.all(
    targets.map(async (target): Promise<BrowserCallOutcome> => {
      try {
        const result = await callSocketRpc(target.socketPath, method, params, timeoutMs);
        return { target, ok: true, result };
      } catch (err) {
        const error =
          err instanceof BridgeClientError
            ? err
            : new BridgeClientError("RPC_ERROR", err instanceof Error ? err.message : String(err));
        return { target, ok: false, error };
      }
    }),
  );
}
