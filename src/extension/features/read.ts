import {
  DEFAULT_EXTRACT_URL_SETTLE_MS,
  DEFAULT_EXTRACT_URL_TIMEOUT_MS,
  MAX_PDF_BYTES,
} from "../../shared/constants";
import { isBlockedUrl, isInspectableTab } from "../../shared/privacy";
import {
  type BrowserKind,
  type PageReadMode,
  type PageReadResult,
  type ScreenshotResult,
  type TabSearchMatch,
  isHttpUrl,
} from "../../shared/protocol";
import { ext } from "../compat";
import type { RawContentReadResult } from "../content/read";
import { type FeatureModule, RpcErrorWithCode } from "../router";
import {
  getActiveTab,
  getPrivacyConfig,
  getVisibleTabs,
  normalizeTab,
  resolveContainerByName,
} from "./core";

const VALID_MODES = new Set<PageReadMode>([
  "auto",
  "article",
  "text",
  "viewport",
  "selection",
  "links",
  "media",
]);

const MAX_CONCURRENCY = 4;
const SEARCH_TAB_TIMEOUT_MS = 2000;

const pdfTabs = new Map<number, { url: string; contentType: string }>();
let pdfTrackingInitialized = false;

export function initPdfTracking(): void {
  if (pdfTrackingInitialized) return;
  pdfTrackingInitialized = true;

  if (ext.webRequest?.onHeadersReceived) {
    try {
      ext.webRequest.onHeadersReceived.addListener(
        (details) => {
          if (details.tabId < 0) return undefined;
          const headers = details.responseHeaders ?? [];
          const ctHeader = headers.find((h) => h.name.toLowerCase() === "content-type");
          const ct = (ctHeader?.value ?? "").toLowerCase();
          if (ct.includes("application/pdf")) {
            pdfTabs.set(details.tabId, { url: details.url, contentType: "application/pdf" });
          } else {
            pdfTabs.delete(details.tabId);
          }
          return undefined;
        },
        { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
        ["responseHeaders"],
      );
    } catch {
      // Ignore if webRequest listener cannot be attached in this context.
    }
  }

  ext.tabs?.onRemoved?.addListener((tabId) => {
    pdfTabs.delete(tabId);
  });
}

function parseMode(raw: unknown): PageReadMode {
  if (typeof raw === "string" && VALID_MODES.has(raw as PageReadMode)) {
    return raw as PageReadMode;
  }
  return "auto";
}

function looksLikePdfUrl(url: string, tabId?: number): boolean {
  if (typeof tabId === "number") {
    const tracked = pdfTabs.get(tabId);
    if (tracked && tracked.url === url) return true;
  }
  try {
    const parsed = new URL(url);
    return parsed.pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function fetchPdfBase64(
  url: string,
): Promise<{ pdfBase64: string; pdfBytes: number } | null> {
  if (isBlockedUrl(url, getPrivacyConfig())) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  try {
    const resp = await fetch(url, {
      credentials: "include",
      signal: controller.signal,
    });
    if (!resp.ok) return null;

    const lenHeader = resp.headers.get("content-length");
    if (lenHeader) {
      const declared = Number(lenHeader);
      if (Number.isFinite(declared) && declared > MAX_PDF_BYTES) {
        return null;
      }
    }

    if (!resp.body) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength > MAX_PDF_BYTES) return null;
      return { pdfBase64: bytesToBase64(buf), pdfBytes: buf.byteLength };
    }

    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_PDF_BYTES) {
        controller.abort();
        return null;
      }
      chunks.push(value);
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return { pdfBase64: bytesToBase64(merged), pdfBytes: total };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      ext.tabs.onUpdated.removeListener(onUpdated);
      ext.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
    };

    const onUpdated = (id: number, changeInfo: { status?: string }) => {
      if (id !== tabId) return;
      if (changeInfo.status === "complete") {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onRemoved = (id: number) => {
      if (id !== tabId || settled) return;
      settled = true;
      cleanup();
      reject(new RpcErrorWithCode("TAB_CLOSED", "Tab was closed before finishing load."));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new RpcErrorWithCode("TIMEOUT", `Timed out waiting ${timeoutMs}ms for tab to load.`));
    }, timeoutMs);

    ext.tabs.onUpdated.addListener(onUpdated);
    ext.tabs.onRemoved.addListener(onRemoved);

    ext.tabs
      .get(tabId)
      .then((tab) => {
        if (!settled && tab.status === "complete" && isHttpUrl(tab.url)) {
          settled = true;
          cleanup();
          resolve();
        }
      })
      .catch(() => {
        // Ignore transient lookup errors.
      });
  });
}

async function buildPdfReadResult(
  tab: chrome.tabs.Tab,
  browser: BrowserKind,
  mode: PageReadMode,
): Promise<PageReadResult> {
  const info = normalizeTab(tab, browser);
  const url = info.url;
  let domain = "";
  try {
    domain = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    domain = "";
  }

  const fetched = await fetchPdfBase64(url);

  return {
    tabId: info.id,
    windowId: info.windowId,
    browser,
    url,
    title: info.title || domain || "PDF Document",
    mode,
    extractedMode: "pdf",
    ...(info.containerId ? { containerId: info.containerId } : {}),
    ...(info.containerName ? { containerName: info.containerName } : {}),
    contentType: "application/pdf",
    isPdf: true,
    pdfBase64: fetched?.pdfBase64 ?? null,
    pdfBytes: fetched?.pdfBytes ?? null,
    markdown: "",
    text: "",
    author: "",
    published: "",
    site: "",
    domain,
    description: "",
    wordCount: 0,
    truncated: false,
    extractedAt: new Date().toISOString(),
  };
}

export interface ReadTabOptions {
  mode?: PageReadMode;
  reloadIfDiscarded?: boolean;
  maxChars?: number;
}

export async function readTabInternal(
  tabId: number,
  browser: BrowserKind,
  options: ReadTabOptions = {},
): Promise<PageReadResult> {
  const mode = options.mode ?? "auto";
  const maxChars =
    typeof options.maxChars === "number" && options.maxChars > 0 ? options.maxChars : undefined;

  let tab: chrome.tabs.Tab;
  try {
    tab = await ext.tabs.get(tabId);
  } catch {
    throw new RpcErrorWithCode("TAB_NOT_FOUND", `Tab ${tabId} not found.`);
  }

  if (tab.incognito) {
    throw new RpcErrorWithCode("INCOGNITO_TAB", "Cannot inspect incognito/private tabs.");
  }

  const url = (tab.url || tab.pendingUrl || "").trim();
  if (!isHttpUrl(url)) {
    throw new RpcErrorWithCode("NON_HTTP_TAB", `Tab ${tabId} is not an HTTP(S) page: ${url || "(empty)"}`);
  }

  if (isBlockedUrl(url, getPrivacyConfig())) {
    throw new RpcErrorWithCode("BLOCKED_URL", "This URL is blocked by the privacy policy.");
  }

  if (tab.discarded) {
    if (!options.reloadIfDiscarded) {
      throw new RpcErrorWithCode(
        "TAB_DISCARDED",
        `Tab ${tabId} is discarded/sleeping. Pass reloadIfDiscarded=true to reload it in the background.`,
      );
    }
    await ext.tabs.reload(tabId);
    await waitForTabComplete(tabId, DEFAULT_EXTRACT_URL_TIMEOUT_MS);
    await new Promise((r) => setTimeout(r, 400));
    tab = await ext.tabs.get(tabId);
  }

  const info = normalizeTab(tab, browser);
  const trackedPdf = pdfTabs.get(tabId);
  if (trackedPdf && trackedPdf.url === info.url) {
    return buildPdfReadResult(tab, browser, mode);
  }

  let payload: RawContentReadResult | undefined;
  try {
    await ext.scripting.executeScript({
      target: { tabId },
      files: ["content/read.js"],
    });

    const results = await ext.scripting.executeScript({
      target: { tabId },
      func: (readMode: PageReadMode, readMaxChars: number | null) => {
        const fn = (
          globalThis as unknown as {
            __nixosIntegrationRead?: (opts: {
              mode?: PageReadMode;
              maxChars?: number;
            }) => Promise<RawContentReadResult>;
          }
        ).__nixosIntegrationRead;
        if (typeof fn !== "function") {
          return { ok: false as const, error: "Read content script did not register." };
        }
        return fn({
          mode: readMode,
          ...(readMaxChars !== null ? { maxChars: readMaxChars } : {}),
        });
      },
      args: [mode, maxChars ?? null],
    });
    payload = results?.[0]?.result as RawContentReadResult | undefined;
  } catch (err) {
    // Firefox/Zen's built-in PDF.js viewer rejects executeScript; fall back to bounded PDF fetch.
    if (looksLikePdfUrl(info.url, tabId)) {
      return buildPdfReadResult(tab, browser, mode);
    }
    throw new RpcErrorWithCode(
      "EXTRACTION_FAILED",
      err instanceof Error ? err.message : String(err),
    );
  }

  if (!payload) {
    if (looksLikePdfUrl(info.url, tabId)) {
      return buildPdfReadResult(tab, browser, mode);
    }
    throw new RpcErrorWithCode(
      "EXTRACTION_FAILED",
      "Content script returned no result (page may restrict script injection).",
    );
  }

  if (!payload.ok) {
    throw new RpcErrorWithCode("EXTRACTION_FAILED", payload.error || "Failed to read page.");
  }

  if (payload.page.isPdf) {
    return buildPdfReadResult(tab, browser, mode);
  }

  return {
    ...payload.page,
    tabId: info.id,
    windowId: info.windowId,
    browser,
    ...(info.containerId ? { containerId: info.containerId } : {}),
    ...(info.containerName ? { containerName: info.containerName } : {}),
  };
}

async function searchContentInTab(
  tabId: number,
  query: string,
  timeoutMs: number = SEARCH_TAB_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const execPromise = ext.scripting.executeScript({
      target: { tabId },
      func: (needle: string) => {
        const q = needle.toLowerCase();
        if (!q || !document.body) return null;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let parts: string[] = [];
        let totalLen = 0;
        let node = walker.nextNode();
        while (node && totalLen < 250_000) {
          const parent = node.parentElement;
          if (parent) {
            const tag = parent.tagName;
            if (
              tag !== "SCRIPT" &&
              tag !== "STYLE" &&
              tag !== "NOSCRIPT" &&
              tag !== "TEMPLATE" &&
              !parent.hasAttribute("hidden") &&
              parent.getAttribute("aria-hidden") !== "true"
            ) {
              const text = (node.nodeValue || "").replace(/\s+/g, " ").trim();
              if (text) {
                parts.push(text);
                totalLen += text.length + 1;
              }
            }
          }
          node = walker.nextNode();
        }
        const full = parts.join(" ");
        const idx = full.toLowerCase().indexOf(q);
        if (idx === -1) return null;
        const start = Math.max(0, idx - 80);
        const end = Math.min(full.length, idx + q.length + 120);
        return full.slice(start, end).trim();
      },
      args: [query],
    });
    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), timeoutMs),
    );
    const results = await Promise.race([execPromise, timeoutPromise]);
    if (!Array.isArray(results) || results.length === 0) return null;
    const snippet = results[0]?.result;
    return typeof snippet === "string" && snippet.length > 0 ? snippet : null;
  } catch {
    return null;
  }
}

async function captureVisibleTabPng(windowId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = ext.tabs.captureVisibleTab(
        windowId,
        { format: "png" },
        (dataUrl: string) => {
          const lastErr = ext.runtime.lastError;
          if (lastErr) {
            reject(new Error(lastErr.message));
          } else {
            resolve(dataUrl);
          }
        },
      ) as unknown as Promise<string> | undefined;
      if (maybePromise && typeof maybePromise.then === "function") {
        void maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export const readFeature: FeatureModule = {
  name: "read",
  methods: {
    "page.readActive": async (params, ctx) => {
      const browser = ctx.getMeta().browser;
      const mode = parseMode(params.mode);
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;

      if (params.visible === true) {
        const visibleTabs = await getVisibleTabs(browser);
        if (visibleTabs.length === 0) {
          throw new RpcErrorWithCode("NO_ACTIVE_TAB", "No visible inspectable browser tabs found.");
        }
        const settled = await mapWithConcurrency(visibleTabs, MAX_CONCURRENCY, async (tab) => {
          try {
            return await readTabInternal(tab.id, browser, { mode, maxChars });
          } catch {
            return null;
          }
        });
        const pages = settled.filter((p): p is PageReadResult => p !== null);
        return { pages };
      }

      const tab = await getActiveTab(browser);
      if (!tab) {
        throw new RpcErrorWithCode("NO_ACTIVE_TAB", "No active inspectable browser tab found.");
      }
      const page = await readTabInternal(tab.id, browser, { mode, maxChars });
      return { page };
    },

    "page.readTab": async (params, ctx) => {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) {
        throw new RpcErrorWithCode("INVALID_PARAMS", "tabId must be a non-negative integer.");
      }
      const mode = parseMode(params.mode);
      const reloadIfDiscarded = params.reloadIfDiscarded === true;
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
      const page = await readTabInternal(tabId, ctx.getMeta().browser, {
        mode,
        reloadIfDiscarded,
        maxChars,
      });
      return { page };
    },

    "page.readTabs": async (params, ctx) => {
      const rawIds = params.tabIds;
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        throw new RpcErrorWithCode("INVALID_PARAMS", "tabIds must be a non-empty array of tab IDs.");
      }
      const tabIds = rawIds.map((v) => Number(v));
      if (tabIds.some((id) => !Number.isInteger(id) || id < 0)) {
        throw new RpcErrorWithCode("INVALID_PARAMS", "All tabIds must be non-negative integers.");
      }

      const browser = ctx.getMeta().browser;
      const mode = parseMode(params.mode);
      const reloadIfDiscarded = params.reloadIfDiscarded === true;
      const maxChars =
        typeof params.maxCharsPerTab === "number"
          ? params.maxCharsPerTab
          : typeof params.maxChars === "number"
            ? params.maxChars
            : undefined;

      const results = await mapWithConcurrency(tabIds, MAX_CONCURRENCY, async (tabId) => {
        try {
          const page = await readTabInternal(tabId, browser, {
            mode,
            reloadIfDiscarded,
            maxChars,
          });
          return { tabId, ok: true as const, page };
        } catch (err) {
          const code = err instanceof RpcErrorWithCode ? err.code : "EXTRACTION_FAILED";
          const message = err instanceof Error ? err.message : String(err);
          return { tabId, ok: false as const, error: { code, message } };
        }
      });

      return { results };
    },

    "page.readUrl": async (params, ctx) => {
      const browser = ctx.getMeta().browser;
      const url = typeof params.url === "string" ? params.url.trim() : "";
      if (!isHttpUrl(url)) {
        throw new RpcErrorWithCode("INVALID_PARAMS", `Invalid HTTP(S) URL: ${url}`);
      }
      if (isBlockedUrl(url, getPrivacyConfig())) {
        throw new RpcErrorWithCode("BLOCKED_URL", "This URL is blocked by the privacy policy.");
      }

      const mode = parseMode(params.mode);
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
      const timeoutMs =
        typeof params.timeoutMs === "number" && params.timeoutMs >= 2000
          ? params.timeoutMs
          : DEFAULT_EXTRACT_URL_TIMEOUT_MS;
      const settleMs =
        typeof params.settleMs === "number" && params.settleMs >= 0
          ? params.settleMs
          : DEFAULT_EXTRACT_URL_SETTLE_MS;

      const containerName = typeof params.container === "string" ? params.container.trim() : "";
      let cookieStoreId: string | undefined;
      if (containerName) {
        const { match, available } = await resolveContainerByName(containerName);
        if (!match) {
          const availText = available.length > 0 ? available.join(", ") : "(none available)";
          throw new RpcErrorWithCode(
            "CONTAINER_NOT_FOUND",
            `Container '${containerName}' not found. Available containers: ${availText}`,
          );
        }
        cookieStoreId = match.cookieStoreId;
      }

      const createProps: Record<string, unknown> = { url, active: false };
      if (cookieStoreId) {
        createProps.cookieStoreId = cookieStoreId;
      }

      const created = await ext.tabs.create(createProps as chrome.tabs.CreateProperties);
      const tabId = created.id;
      if (typeof tabId !== "number") {
        throw new RpcErrorWithCode("TAB_CREATE_FAILED", "Browser failed to create background tab.");
      }

      try {
        await waitForTabComplete(tabId, timeoutMs);
        if (settleMs > 0) {
          await new Promise((r) => setTimeout(r, settleMs));
        }
        const page = await readTabInternal(tabId, browser, { mode, maxChars });
        return { page };
      } finally {
        try {
          await ext.tabs.remove(tabId);
        } catch {
          // Tab already closed.
        }
      }
    },

    "page.searchTabs": async (params, ctx) => {
      const browser = ctx.getMeta().browser;
      const query = typeof params.query === "string" ? params.query.trim() : "";
      if (!query) {
        throw new RpcErrorWithCode("INVALID_PARAMS", "query is required.");
      }
      const inContent = params.inContent === true;
      const space = typeof params.space === "string" ? params.space.trim().toLowerCase() : "";
      const limit =
        typeof params.limit === "number" && params.limit > 0
          ? Math.min(200, Math.floor(params.limit))
          : 50;

      const cfg = getPrivacyConfig();
      const rawTabs = await ext.tabs.query({});
      const needle = query.toLowerCase();

      const inspectableTabs = rawTabs
        .filter((t) => typeof t.id === "number" && t.id >= 0 && isInspectableTab(t, cfg))
        .map((t) => normalizeTab(t, browser))
        .filter((t) => (!space ? true : (t.containerName || "").toLowerCase() === space));

      let skippedDiscarded = 0;

      const evaluated = await mapWithConcurrency(inspectableTabs, MAX_CONCURRENCY, async (tab) => {
        const matchedIn: ("title" | "url" | "content")[] = [];
        if (tab.title.toLowerCase().includes(needle)) matchedIn.push("title");
        if (tab.url.toLowerCase().includes(needle)) matchedIn.push("url");

        let snippet: string | undefined;
        if (inContent) {
          if (tab.discarded) {
            skippedDiscarded += 1;
          } else {
            const contentSnippet = await searchContentInTab(tab.id, query);
            if (contentSnippet) {
              matchedIn.push("content");
              snippet = contentSnippet;
            }
          }
        }

        if (matchedIn.length === 0) return null;
        const match: TabSearchMatch = {
          tab,
          matchedIn,
          ...(snippet ? { snippet } : {}),
        };
        return match;
      });

      const matches = evaluated
        .filter((m): m is TabSearchMatch => m !== null)
        .slice(0, limit);

      return { matches, skippedDiscarded };
    },

    "page.screenshot": async (params, ctx): Promise<ScreenshotResult> => {
      const browser = ctx.getMeta().browser;
      const cfg = getPrivacyConfig();

      let tab: chrome.tabs.Tab | null = null;
      if (params.tabId !== undefined && params.tabId !== null) {
        const tabId = Number(params.tabId);
        if (!Number.isInteger(tabId) || tabId < 0) {
          throw new RpcErrorWithCode("INVALID_PARAMS", "tabId must be a non-negative integer.");
        }
        try {
          tab = await ext.tabs.get(tabId);
        } catch {
          throw new RpcErrorWithCode("TAB_NOT_FOUND", `Tab ${tabId} not found.`);
        }
      } else {
        const activeInfo = await getActiveTab(browser);
        if (!activeInfo) {
          throw new RpcErrorWithCode("NO_ACTIVE_TAB", "No active inspectable browser tab found.");
        }
        tab = await ext.tabs.get(activeInfo.id);
      }

      if (!tab || typeof tab.id !== "number") {
        throw new RpcErrorWithCode("NO_ACTIVE_TAB", "Target tab not found.");
      }
      if (tab.incognito) {
        throw new RpcErrorWithCode("INCOGNITO_TAB", "Cannot screenshot incognito/private tabs.");
      }

      const url = (tab.url || tab.pendingUrl || "").trim();
      if (!isHttpUrl(url) || isBlockedUrl(url, cfg)) {
        throw new RpcErrorWithCode("BLOCKED_URL", "Cannot screenshot blocked or non-HTTP(S) tabs.");
      }

      let dataUrl: string;
      try {
        if (typeof ext.tabs.captureTab === "function") {
          // Firefox/Zen: captures any tab (including inactive Split View panes) by ID without switching focus.
          dataUrl = await ext.tabs.captureTab(tab.id, { format: "png" });
        } else {
          // Chromium/Helium: verify tab is active without silently switching focus.
          if (!tab.active) {
            throw new RpcErrorWithCode(
              "TAB_NOT_VISIBLE",
              `Tab ${tab.id} is not active in its window; cannot capture inactive tab without switching focus.`,
            );
          }
          const winId =
            typeof params.windowId === "number" ? params.windowId : (tab.windowId ?? -1);
          dataUrl = await captureVisibleTabPng(winId);
        }
      } catch (err) {
        if (err instanceof RpcErrorWithCode) throw err;
        throw new RpcErrorWithCode(
          "SCREENSHOT_FAILED",
          err instanceof Error ? err.message : String(err),
        );
      }

      const prefix = "data:image/png;base64,";
      const dataBase64 = dataUrl.startsWith(prefix)
        ? dataUrl.slice(prefix.length)
        : dataUrl.replace(/^data:[^;]+;base64,/, "");

      return {
        tabId: tab.id,
        windowId: tab.windowId ?? -1,
        browser,
        url,
        title: (tab.title || "").trim(),
        mimeType: "image/png",
        dataBase64,
      };
    },
  },
};
