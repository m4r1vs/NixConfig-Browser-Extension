import { chmodSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { Socket, UnixSocketListener } from "bun";
import { DEFAULT_RPC_TIMEOUT_MS, EXTENSION_VERSION } from "../shared/constants";
import {
  type PrivacyConfig,
  isBlockedUrl,
  sanitizeAmbientUrl,
} from "../shared/privacy";
import {
  type ActiveTabSummary,
  type BrowserInstanceInfo,
  type BrowserKind,
  type BrowserMeta,
  NdjsonDecoder,
  type RpcRequest,
  type RpcResponse,
  type WireMessage,
  encodeNdjson,
} from "../shared/protocol";
import { listActionDescriptors, runConfiguredAction, runHostNotification } from "./actions";
import { loadPrivacyConfig } from "./privacy";

interface SocketClientData {
  decoder: NdjsonDecoder;
}

interface PendingExtensionCall {
  resolve: (res: RpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface OsBrowserIdentity {
  browser: BrowserKind;
  browserName: string;
  browserPid: number;
}

export function classifyBrowserProcess(
  comm: string,
  cmdline: string,
): { browser: BrowserKind; browserName: string } | null {
  const c = comm.trim().toLowerCase();
  const full = `${c} ${cmdline.trim().toLowerCase()}`;
  if (!full.trim()) return null;

  // Check Zen before Firefox because Zen's cmdline/Gecko internals reference Firefox/Mozilla.
  if (
    c.includes("zen") ||
    /(^|[\s/._-])zen(-beta|-twilight|-bin|-browser|-wrapped)?([\s/._-]|$)/.test(full)
  ) {
    return { browser: "zen", browserName: "Zen Browser" };
  }

  // Check Helium before Chromium because Helium is Chromium-based.
  if (
    c.includes("helium") ||
    /(^|[\s/._-])helium(-browser|-bin|-wrapped)?([\s/._-]|$)/.test(full)
  ) {
    return { browser: "helium", browserName: "Helium" };
  }

  if (
    c.includes("firefox") ||
    c.includes("librewolf") ||
    c.includes("floorp") ||
    /(^|[\s/._-])(firefox|librewolf|floorp)([\s/._-]|$)/.test(full)
  ) {
    return { browser: "firefox", browserName: "Firefox" };
  }

  if (
    c.includes("chromium") ||
    c.includes("chrome") ||
    c.includes("brave") ||
    c.includes("vivaldi") ||
    /(^|[\s/._-])(chromium|chrome|brave|vivaldi)([\s/._-]|$)/.test(full)
  ) {
    return { browser: "chromium", browserName: "Chromium" };
  }

  return null;
}

function readLinuxProcInfo(pid: number): { comm: string; cmdline: string; ppid: number } | null {
  try {
    const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    let cmdline = "";
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
    } catch {
      cmdline = "";
    }
    let ppid = 0;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1) {
        const rest = stat.slice(closeParen + 2).trim().split(/\s+/);
        // fields after comm: state (0), ppid (1)
        const parsedPpid = Number(rest[1]);
        if (Number.isInteger(parsedPpid) && parsedPpid > 0) {
          ppid = parsedPpid;
        }
      }
    } catch {
      ppid = 0;
    }
    return { comm, cmdline, ppid };
  } catch {
    return null;
  }
}

function readMacProcInfo(pid: number): { comm: string; cmdline: string; ppid: number } | null {
  try {
    const res = Bun.spawnSync(["ps", "-o", "ppid=,comm=,args=", "-p", String(pid)], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode !== 0) return null;
    const line = new TextDecoder().decode(res.stdout).trim();
    if (!line) return null;
    const match = line.match(/^(\d+)\s+(\S+)\s*(.*)$/);
    if (!match) return null;
    const ppid = Number(match[1]);
    const comm = match[2] ?? "";
    const cmdline = match[3] ?? comm;
    return { comm, cmdline, ppid: Number.isInteger(ppid) ? ppid : 0 };
  } catch {
    return null;
  }
}

export function detectOsBrowserIdentity(
  startPid: number = process.ppid,
): OsBrowserIdentity | null {
  let pid = startPid;
  const visited = new Set<number>();

  for (let depth = 0; depth < 5 && pid > 1 && !visited.has(pid); depth += 1) {
    visited.add(pid);
    const info =
      process.platform === "linux"
        ? readLinuxProcInfo(pid)
        : process.platform === "darwin"
          ? readMacProcInfo(pid)
          : null;
    if (!info) break;

    const classified = classifyBrowserProcess(info.comm, info.cmdline);
    if (classified) {
      return {
        browser: classified.browser,
        browserName: classified.browserName,
        browserPid: pid,
      };
    }

    if (info.ppid <= 1 || info.ppid === pid) break;
    pid = info.ppid;
  }

  return null;
}

export interface NativeBridgeHostOptions {
  socketDir: string;
  pid?: number;
  actionsConfigPath?: string;
  privacyConfigPath?: string;
  osIdentity?: OsBrowserIdentity | null;
  sendNative: (msg: WireMessage) => void;
  defaultTimeoutMs?: number;
}

export class NativeBridgeHost {
  readonly socketPath: string;
  private readonly pid: number;
  private readonly osIdentity: OsBrowserIdentity | null;
  private readonly actionsConfigPath?: string;
  private readonly privacyConfigPath?: string;
  private readonly privacyConfig: PrivacyConfig;
  private readonly sendNative: (msg: WireMessage) => void;
  private readonly defaultTimeoutMs: number;
  private readonly connectedAt = Date.now();
  private readonly pending = new Map<string, PendingExtensionCall>();
  private listener: UnixSocketListener<SocketClientData> | null = null;
  private reqSeq = 0;

  private meta: BrowserMeta;
  private focused = false;
  private lastFocusedAt = Date.now();
  private activeTab: ActiveTabSummary | null = null;

  constructor(options: NativeBridgeHostOptions) {
    this.pid = options.pid ?? process.pid;
    this.actionsConfigPath = options.actionsConfigPath;
    this.privacyConfigPath = options.privacyConfigPath;
    this.privacyConfig = loadPrivacyConfig(this.privacyConfigPath);
    this.osIdentity =
      options.osIdentity !== undefined ? options.osIdentity : detectOsBrowserIdentity();
    this.sendNative = options.sendNative;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

    this.meta = {
      browser: this.osIdentity?.browser ?? "unknown",
      browserName: this.osIdentity?.browserName ?? "Browser",
      version: "",
      extensionVersion: EXTENSION_VERSION,
      features: [],
    };

    mkdirSync(options.socketDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(options.socketDir, 0o700);
    } catch {
      // Best-effort permissions tightening.
    }
    this.socketPath = path.join(options.socketDir, `bridge-${this.pid}.sock`);
  }

  private sanitizeActiveTab(tab: ActiveTabSummary | null | undefined): ActiveTabSummary | null {
    if (!tab || typeof tab !== "object") return null;
    const url = typeof tab.url === "string" ? tab.url.trim() : "";
    if (!url || isBlockedUrl(url, this.privacyConfig)) {
      return null;
    }
    return {
      id: typeof tab.id === "number" ? tab.id : -1,
      windowId: typeof tab.windowId === "number" ? tab.windowId : -1,
      url: sanitizeAmbientUrl(url, this.privacyConfig),
      title: typeof tab.title === "string" ? tab.title.trim() : "",
    };
  }

  getInstanceInfo(): BrowserInstanceInfo {
    return {
      ...this.meta,
      pid: this.pid,
      ...(this.osIdentity ? { browserPid: this.osIdentity.browserPid } : {}),
      socketPath: this.socketPath,
      focused: this.focused,
      lastFocusedAt: this.lastFocusedAt,
      connectedAt: this.connectedAt,
      activeTab: this.activeTab,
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
        // Merge metadata from extension while preserving OS-verified browser identity
        // (e.g. Zen reports "firefox" and Helium reports "chromium" from inside the browser).
        this.meta = {
          browser: this.osIdentity ? this.osIdentity.browser : msg.meta.browser,
          browserName: this.osIdentity ? this.osIdentity.browserName : msg.meta.browserName,
          version: msg.meta.version,
          extensionVersion: msg.meta.extensionVersion,
          features: Array.isArray(msg.meta.features) ? msg.meta.features : [],
        };
        this.focused = msg.focused;
        this.lastFocusedAt = msg.lastFocusedAt;
        if (msg.activeTab !== undefined) {
          this.activeTab = this.sanitizeActiveTab(msg.activeTab);
        }

        // Propagate authoritative browser identity + user privacy config back to extension.
        try {
          this.sendNative({
            type: "event",
            event: "host-identity",
            browser: this.meta.browser,
            browserName: this.meta.browserName,
            privacyConfig: this.privacyConfig,
          });
        } catch {
          // Ignore write failures if port closed.
        }
      } else if (msg.event === "focus") {
        this.focused = msg.focused;
        this.lastFocusedAt = msg.lastFocusedAt;
      } else if (msg.event === "active-tab") {
        this.activeTab = this.sanitizeActiveTab(msg.tab);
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
