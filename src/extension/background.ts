import { DEFAULT_RPC_TIMEOUT_MS, EXTENSION_VERSION, NATIVE_HOST_NAME } from "../shared/constants";
import { isLoopbackUrl } from "../shared/privacy";
import type {
  ActionDescriptor,
  ActiveTabSummary,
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
  invokeHostActionFromMenu,
  listHostActions,
  parseActionMenuId,
  syncContextMenus,
} from "./features/actions";
import {
  coreFeature,
  getActiveTab,
  initContainerCache,
  setPrivacyConfig,
  setTrackedFocusedWindowId,
  toActiveTabSummary,
} from "./features/core";
import {
  diagnosticsFeature,
  initDiagnosticsListeners,
  recordConsoleDiagnostic,
} from "./features/diagnostics";
import { extractFeature } from "./features/extract";
import { historyFeature } from "./features/history";
import { initPdfTracking, readFeature } from "./features/read";
import { type FeatureContext, RpcRouter } from "./router";

const router = new RpcRouter();
router.register(coreFeature);
router.register(extractFeature);
router.register(readFeature);
router.register(historyFeature);
router.register(diagnosticsFeature);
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
let lastFocusedWindowId: number | null = null;
let lastSentActiveTabKey = "";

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

async function computeActiveTabSummary(
  focusedWindowId: number | null = lastFocusedWindowId,
): Promise<ActiveTabSummary | null> {
  try {
    const tab = await getActiveTab(browserMeta.browser, { focusedWindowId });
    return toActiveTabSummary(tab);
  } catch {
    return null;
  }
}

async function pushActiveTab(
  focusedWindowId: number | null = lastFocusedWindowId,
  force = false,
): Promise<void> {
  const summary = await computeActiveTabSummary(focusedWindowId);
  const key = summary
    ? `${summary.id}|${summary.windowId}|${summary.url}|${summary.title}`
    : "null";
  if (!force && key === lastSentActiveTabKey) return;
  lastSentActiveTabKey = key;
  sendEvent({
    type: "event",
    event: "active-tab",
    tab: summary,
  });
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

  if (msg.type === "event" && msg.event === "host-identity") {
    browserMeta = {
      ...browserMeta,
      browser: msg.browser,
      browserName: msg.browserName,
    };
    if (msg.privacyConfig) {
      setPrivacyConfig(msg.privacyConfig);
    }
    // Re-evaluate and push active tab under any updated privacy policy.
    void pushActiveTab(lastFocusedWindowId, true);
    return;
  }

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
    lastSentActiveTabKey = "";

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

    void pushActiveTab(lastFocusedWindowId, true);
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

// Track browser focus and active-tab changes for multi-browser routing and ambient context.
ext.windows.onFocusChanged.addListener((windowId: number) => {
  const noneId = ext.windows.WINDOW_ID_NONE ?? -1;
  if (windowId === noneId) {
    updateFocus(false);
    return;
  }
  lastFocusedWindowId = windowId;
  setTrackedFocusedWindowId(windowId);
  updateFocus(true);
  void pushActiveTab(windowId);
});

ext.tabs.onActivated.addListener((activeInfo) => {
  lastFocusedWindowId = activeInfo.windowId;
  setTrackedFocusedWindowId(activeInfo.windowId);
  updateFocus(true);
  void pushActiveTab(activeInfo.windowId);
});

ext.tabs.onRemoved.addListener((_tabId, removeInfo) => {
  if (removeInfo.windowId === lastFocusedWindowId) {
    void pushActiveTab(lastFocusedWindowId);
  }
});

ext.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab.active || tab.windowId !== lastFocusedWindowId) {
    return;
  }
  if (
    changeInfo.url !== undefined ||
    changeInfo.title !== undefined ||
    changeInfo.status === "complete"
  ) {
    void pushActiveTab(lastFocusedWindowId);
  }
});

// Popup & internal content-script messaging
interface InternalRuntimeMessage {
  kind: "popup.state" | "popup.runAction" | "popup.reconnect" | "diag.console";
  actionId?: string;
  inputKind?: ActionDescriptor["input"];
  entry?: {
    level?: string;
    message?: string;
    source?: string;
    timestamp?: number;
    pageUrl?: string;
  };
}

ext.runtime.onMessage.addListener(
  (raw: unknown, sender: chrome.runtime.MessageSender, sendResponse: (res: unknown) => void) => {
    const req = raw as InternalRuntimeMessage;
    if (!req || typeof req !== "object" || typeof req.kind !== "string") {
      return false;
    }

    if (req.kind === "diag.console") {
      const tab = sender.tab;
      const tabId = tab?.id;
      const senderUrl = sender.url || tab?.url || "";
      if (
        typeof tabId === "number" &&
        tabId >= 0 &&
        !tab?.incognito &&
        isLoopbackUrl(senderUrl) &&
        req.entry
      ) {
        recordConsoleDiagnostic(tabId, browserMeta.browser, {
          ...req.entry,
          pageUrl: req.entry.pageUrl || senderUrl,
        });
      }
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
        const activeTab = await getActiveTab(browserMeta.browser, {
          focusedWindowId: lastFocusedWindowId,
        });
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

// Unified context menu handler (reMarkable link extraction + Ask Computer page/selection/link).
if (ext.contextMenus) {
  ext.contextMenus.onClicked.addListener((info, tab) => {
    const actionId = parseActionMenuId(info.menuItemId);
    if (!actionId) return;

    void (async () => {
      try {
        await ext.action?.setBadgeText?.({ text: "…" });
        await ext.action?.setBadgeBackgroundColor?.({ color: "#3b6ea5" });
        const result = await invokeHostActionFromMenu(featureContext, actionId, info, tab);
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

async function init(): Promise<void> {
  initContainerCache();
  initPdfTracking();
  initDiagnosticsListeners(() => browserMeta.browser);

  browserMeta = await detectBrowserMeta(router.listFeatures());
  try {
    const win = await ext.windows.getLastFocused();
    isWindowFocused = Boolean(win?.focused);
    lastFocusedAt = Date.now();
    if (typeof win?.id === "number" && win.id >= 0 && !win.incognito) {
      lastFocusedWindowId = win.id;
      setTrackedFocusedWindowId(win.id);
    }
  } catch {
    isWindowFocused = true;
    lastFocusedAt = Date.now();
  }
  connectNative();
}

void init();
