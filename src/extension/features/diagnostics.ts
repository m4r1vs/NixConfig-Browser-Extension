import {
  LOOPBACK_CONTENT_MATCHES,
  MAX_DIAGNOSTIC_ENTRIES_PER_KIND,
} from "../../shared/constants";
import { isLoopbackUrl } from "../../shared/privacy";
import type { BrowserKind, DiagnosticErrorEntry } from "../../shared/protocol";
import { ext } from "../compat";
import type { FeatureModule } from "../router";

interface TabDiagnosticBuckets {
  console: DiagnosticErrorEntry[];
  network: DiagnosticErrorEntry[];
}

const BENIGN_NETWORK_ERRORS = new Set(["NS_BINDING_ABORTED", "net::ERR_ABORTED"]);

const tabDiagnostics = new Map<number, TabDiagnosticBuckets>();
let listenersInitialized = false;

function getOrCreateBuckets(tabId: number): TabDiagnosticBuckets {
  let buckets = tabDiagnostics.get(tabId);
  if (!buckets) {
    buckets = { console: [], network: [] };
    tabDiagnostics.set(tabId, buckets);
  }
  return buckets;
}

function pushBounded(list: DiagnosticErrorEntry[], entry: DiagnosticErrorEntry): void {
  list.push(entry);
  if (list.length > MAX_DIAGNOSTIC_ENTRIES_PER_KIND) {
    list.splice(0, list.length - MAX_DIAGNOSTIC_ENTRIES_PER_KIND);
  }
}

export function recordConsoleDiagnostic(
  tabId: number,
  browser: BrowserKind,
  payload: {
    level?: string;
    message?: string;
    source?: string;
    timestamp?: number;
    pageUrl?: string;
  },
): void {
  if (tabId < 0) return;
  const pageUrl = (payload.pageUrl || "").trim();
  if (!isLoopbackUrl(pageUrl)) return;
  const message = (payload.message || "").trim();
  if (!message) return;

  const entry: DiagnosticErrorEntry = {
    timestamp: typeof payload.timestamp === "number" ? payload.timestamp : Date.now(),
    tabId,
    browser,
    pageUrl,
    kind: "console",
    level: payload.level === "warn" ? "warn" : "error",
    message,
    ...(payload.source ? { source: payload.source } : {}),
  };

  pushBounded(getOrCreateBuckets(tabId).console, entry);
}

export function initDiagnosticsListeners(getBrowser: () => BrowserKind): void {
  if (listenersInitialized) return;
  listenersInitialized = true;

  const loopbackFilter = { urls: [...LOOPBACK_CONTENT_MATCHES] };

  if (ext.webRequest?.onBeforeRequest) {
    try {
      // Clear stale diagnostics for a tab when a new main-frame loopback navigation starts.
      ext.webRequest.onBeforeRequest.addListener(
        (details) => {
          if (details.tabId >= 0) {
            tabDiagnostics.delete(details.tabId);
          }
          return undefined;
        },
        { urls: [...LOOPBACK_CONTENT_MATCHES], types: ["main_frame"] },
      );
    } catch {
      // Ignore if webRequest is unavailable.
    }
  }

  if (ext.webRequest?.onCompleted) {
    try {
      ext.webRequest.onCompleted.addListener((details) => {
        if (details.tabId < 0) return;
        if (details.statusCode < 400) return;
        if (!isLoopbackUrl(details.url)) return;

        const detailsAny = details as chrome.webRequest.OnCompletedDetails & {
          documentUrl?: string;
          originUrl?: string;
        };
        const pageUrl =
          detailsAny.documentUrl || detailsAny.originUrl || details.initiator || details.url;

        pushBounded(getOrCreateBuckets(details.tabId).network, {
          timestamp: Math.round(details.timeStamp || Date.now()),
          tabId: details.tabId,
          browser: getBrowser(),
          pageUrl,
          kind: "network",
          level: details.statusCode >= 500 ? "error" : "warn",
          message: `HTTP ${details.statusCode} ${details.method} ${details.url}`,
          url: details.url,
          method: details.method,
          resourceType: details.type,
          statusCode: details.statusCode,
        });
      }, loopbackFilter);
    } catch {
      // Ignore if webRequest is unavailable.
    }
  }

  if (ext.webRequest?.onErrorOccurred) {
    try {
      ext.webRequest.onErrorOccurred.addListener((details) => {
        if (details.tabId < 0) return;
        if (BENIGN_NETWORK_ERRORS.has(details.error)) return;
        if (!isLoopbackUrl(details.url)) return;

        const detailsAny = details as chrome.webRequest.OnErrorOccurredDetails & {
          documentUrl?: string;
          originUrl?: string;
        };
        const pageUrl =
          detailsAny.documentUrl || detailsAny.originUrl || details.initiator || details.url;

        pushBounded(getOrCreateBuckets(details.tabId).network, {
          timestamp: Math.round(details.timeStamp || Date.now()),
          tabId: details.tabId,
          browser: getBrowser(),
          pageUrl,
          kind: "network",
          level: "error",
          message: `${details.error} ${details.method} ${details.url}`,
          url: details.url,
          method: details.method,
          resourceType: details.type,
          error: details.error,
        });
      }, loopbackFilter);
    } catch {
      // Ignore if webRequest is unavailable.
    }
  }

  ext.tabs?.onRemoved?.addListener((tabId) => {
    tabDiagnostics.delete(tabId);
  });
}

export const diagnosticsFeature: FeatureModule = {
  name: "diagnostics",
  methods: {
    "diagnostics.errors": (params) => {
      const tabId =
        params.tabId !== undefined && params.tabId !== null ? Number(params.tabId) : undefined;
      const kind =
        params.kind === "console" || params.kind === "network" ? params.kind : "all";
      const sinceMs = typeof params.sinceMs === "number" ? params.sinceMs : undefined;
      const limit =
        typeof params.limit === "number" && params.limit > 0
          ? Math.min(400, Math.floor(params.limit))
          : 100;

      const entries: DiagnosticErrorEntry[] = [];
      const sources =
        tabId !== undefined && Number.isInteger(tabId)
          ? (() => {
              const b = tabDiagnostics.get(tabId);
              return b ? [b] : [];
            })()
          : Array.from(tabDiagnostics.values());

      for (const bucket of sources) {
        if (kind === "all" || kind === "console") {
          entries.push(...bucket.console);
        }
        if (kind === "all" || kind === "network") {
          entries.push(...bucket.network);
        }
      }

      const filtered =
        sinceMs !== undefined ? entries.filter((e) => e.timestamp >= sinceMs) : entries;

      filtered.sort((a, b) => a.timestamp - b.timestamp);
      const bounded = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
      return { entries: bounded };
    },

    "diagnostics.clear": (params) => {
      if (params.tabId !== undefined && params.tabId !== null) {
        const tabId = Number(params.tabId);
        const existing = tabDiagnostics.get(tabId);
        const cleared = existing ? existing.console.length + existing.network.length : 0;
        tabDiagnostics.delete(tabId);
        return { cleared };
      }

      let cleared = 0;
      for (const bucket of tabDiagnostics.values()) {
        cleared += bucket.console.length + bucket.network.length;
      }
      tabDiagnostics.clear();
      return { cleared };
    },
  },
};
