import { DEFAULT_RPC_TIMEOUT_MS, EXTENSION_VERSION, NATIVE_HOST_NAME } from "../shared/constants";
import type {
  ActionDescriptor,
  BridgeEvent,
  BrowserMeta,
  RpcRequest,
  RpcResponse,
  WireMessage,
} from "../shared/protocol";
import { detectBrowserMeta, ext } from "./compat";
import {
  actionsFeature,
  invokeHostAction,
  invokeHostActionOnLink,
  listHostActions,
  parseActionMenuId,
  syncContextMenus,
} from "./features/actions";
import { coreFeature, getActiveTab } from "./features/core";
import { extractFeature } from "./features/extract";
import { type FeatureContext, RpcRouter } from "./router";

const router = new RpcRouter();
router.register(coreFeature);
router.register(extractFeature);
router.register(actionsFeature);

let browserMeta: BrowserMeta = {
  browser: "unknown",
  browserName: "Browser",
  version: "",
  extensionVersion: EXTENSION_VERSION,
  features: router.listFeatures(),
};

let nativePort: chrome.runtime.Port | null = null;
let lastDisconnectError = "";
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let isWindowFocused = true;
let lastFocusedAt = Date.now();

interface PendingHostCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pendingHostCalls = new Map<string, PendingHostCall>();
let hostReqSeq = 0;

function nextRequestId(): string {
  hostReqSeq += 1;
  return `ext-${Date.now()}-${hostReqSeq}`;
}

function sendEvent(event: BridgeEvent): void {
  if (!nativePort) return;
  try {
    nativePort.postMessage(event);
  } catch {
    // Port closed; onDisconnect handler will trigger reconnect.
  }
}

function callHost(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
): Promise<unknown> {
  if (!nativePort) {
    connectNative();
  }
  const port = nativePort;
  if (!port) {
    return Promise.reject(
      new Error(
        lastDisconnectError
          ? `Native host disconnected: ${lastDisconnectError}`
          : "Native host is not connected.",
      ),
    );
  }

  const id = nextRequestId();
  const req: RpcRequest = { type: "request", id, method, params };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHostCalls.delete(id);
      reject(new Error(`Timed out waiting for native host response to ${method}`));
    }, timeoutMs);

    pendingHostCalls.set(id, { resolve, reject, timer });
    try {
      port.postMessage(req);
    } catch (err) {
      clearTimeout(timer);
      pendingHostCalls.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

const featureContext: FeatureContext = {
  getMeta: () => browserMeta,
  callHost,
};

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(reconnectAttempt, 5));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, delayMs);
}

async function handleNativeMessage(raw: unknown): Promise<void> {
  const msg = raw as WireMessage;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "response" && typeof msg.id === "string") {
    const pending = pendingHostCalls.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingHostCalls.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      pending.reject(new Error(msg.error?.message || "Native host error"));
    }
    return;
  }

  if (msg.type === "request" && typeof msg.id === "string" && typeof msg.method === "string") {
    const response: RpcResponse = await router.dispatch(msg, featureContext);
    try {
      nativePort?.postMessage(response);
    } catch {
      // Host exited while request was in flight.
    }
  }
}

function connectNative(): void {
  if (nativePort) return;
  try {
    const port = ext.runtime.connectNative(NATIVE_HOST_NAME);
    nativePort = port;
    lastDisconnectError = "";
    reconnectAttempt = 0;

    port.onMessage.addListener((msg: unknown) => {
      void handleNativeMessage(msg);
    });

    port.onDisconnect.addListener(() => {
      const errMsg = ext.runtime.lastError?.message ?? "";
      lastDisconnectError = errMsg;
      nativePort = null;

      for (const [id, pending] of pendingHostCalls.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(errMsg || "Native host disconnected"));
        pendingHostCalls.delete(id);
      }
      scheduleReconnect();
    });

    sendEvent({
      type: "event",
      event: "hello",
      meta: browserMeta,
      focused: isWindowFocused,
      lastFocusedAt,
    });

    void syncContextMenus(featureContext);
  } catch (err) {
    lastDisconnectError = err instanceof Error ? err.message : String(err);
    nativePort = null;
    scheduleReconnect();
  }
}

function updateFocus(focused: boolean): void {
  isWindowFocused = focused;
  if (focused) {
    lastFocusedAt = Date.now();
  }
  sendEvent({
    type: "event",
    event: "focus",
    focused: isWindowFocused,
    lastFocusedAt,
  });
}

// Track browser focus changes so multi-browser selection (Zen + Helium) works
// without relying on Hyprland / window-manager scraping.
ext.windows.onFocusChanged.addListener((windowId: number) => {
  const noneId = ext.windows.WINDOW_ID_NONE ?? -1;
  updateFocus(windowId !== noneId);
});

ext.tabs.onActivated.addListener(() => {
  updateFocus(true);
});

// Popup & internal extension messaging
interface PopupRequest {
  kind: "popup.state" | "popup.runAction" | "popup.reconnect";
  actionId?: string;
  inputKind?: ActionDescriptor["input"];
}

ext.runtime.onMessage.addListener(
  (raw: unknown, _sender: chrome.runtime.MessageSender, sendResponse: (res: unknown) => void) => {
    const req = raw as PopupRequest;
    if (!req || typeof req !== "object" || typeof req.kind !== "string") {
      return false;
    }

    if (req.kind === "popup.reconnect") {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      reconnectAttempt = 0;
      connectNative();
      sendResponse({ ok: true, connected: nativePort !== null });
      return false;
    }

    if (req.kind === "popup.state") {
      void (async () => {
        if (!nativePort) connectNative();
        const activeTab = await getActiveTab(browserMeta.browser);
        let actions: ActionDescriptor[] = [];
        let hostError = lastDisconnectError;
        if (nativePort) {
          try {
            actions = await listHostActions(featureContext);
          } catch (err) {
            hostError = err instanceof Error ? err.message : String(err);
          }
        }
        sendResponse({
          ok: true,
          connected: nativePort !== null && !hostError,
          error: hostError,
          meta: browserMeta,
          activeTab,
          actions,
        });
      })();
      return true;
    }

    if (req.kind === "popup.runAction" && req.actionId) {
      void (async () => {
        try {
          const result = await invokeHostAction(featureContext, req.actionId!, req.inputKind);
          sendResponse({ ok: result.ok, result });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return true;
    }

    return false;
  },
);

// Keepalive alarm ensures the service worker / event page reconnects if ever suspended.
const KEEPALIVE_ALARM = "nixos-integration-keepalive";
if (ext.alarms) {
  ext.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  ext.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM && !nativePort) {
      connectNative();
    }
  });
}

// Context menu support (e.g., right-clicking a link -> "Send to reMarkable").
if (ext.contextMenus) {
  ext.contextMenus.onClicked.addListener((info, tab) => {
    const actionId = parseActionMenuId(info.menuItemId);
    if (!actionId) return;

    const cookieStoreId = (tab as (chrome.tabs.Tab & { cookieStoreId?: string }) | undefined)
      ?.cookieStoreId;
    const windowId = tab?.windowId;

    void (async () => {
      try {
        await ext.action?.setBadgeText?.({ text: "…" });
        await ext.action?.setBadgeBackgroundColor?.({ color: "#3b6ea5" });
        const result = info.linkUrl
          ? await invokeHostActionOnLink(featureContext, actionId, info.linkUrl, {
              cookieStoreId,
              windowId,
            })
          : await invokeHostAction(featureContext, actionId);
        if (result.ok) {
          await ext.action?.setBadgeText?.({ text: "" });
        } else {
          await ext.action?.setBadgeText?.({ text: "!" });
          await ext.action?.setBadgeBackgroundColor?.({ color: "#c0392b" });
          setTimeout(() => {
            void ext.action?.setBadgeText?.({ text: "" });
          }, 5000);
        }
      } catch {
        await ext.action?.setBadgeText?.({ text: "!" });
        await ext.action?.setBadgeBackgroundColor?.({ color: "#c0392b" });
        setTimeout(() => {
          void ext.action?.setBadgeText?.({ text: "" });
        }, 5000);
      }
    })();
  });
}

// Keyboard shortcut command support (optional default action trigger).
if (ext.commands) {
  ext.commands.onCommand.addListener((command: string) => {
    if (command === "run-primary-action") {
      void (async () => {
        try {
          const actions = await listHostActions(featureContext);
          const primary = actions[0];
          if (primary) {
            await invokeHostAction(featureContext, primary.id, primary.input);
          }
        } catch {
          // Action errors are surfaced via host notification if configured.
        }
      })();
    }
  });
}

async function init(): Promise<void> {
  browserMeta = await detectBrowserMeta(router.listFeatures());
  try {
    const win = await ext.windows.getLastFocused();
    isWindowFocused = Boolean(win?.focused);
    lastFocusedAt = Date.now();
  } catch {
    isWindowFocused = true;
    lastFocusedAt = Date.now();
  }
  connectNative();
}

void init();
