import {
  type PrivacyConfig,
  isInspectableTab,
  sanitizeAmbientUrl,
} from "../../shared/privacy";
import {
  type ActiveTabSummary,
  type BrowserKind,
  type PinnedTabInfo,
  type TabInfo,
  isHttpUrl,
} from "../../shared/protocol";
import { type ContextualIdentity, ext } from "../compat";
import { type FeatureModule, RpcErrorWithCode } from "../router";

let runtimePrivacyConfig: PrivacyConfig = {};
let trackedFocusedWindowId: number | null = null;

const containerCache = new Map<string, ContextualIdentity>();
let containerCacheInitialized = false;

export function getPrivacyConfig(): PrivacyConfig {
  return runtimePrivacyConfig;
}

export function setPrivacyConfig(config: PrivacyConfig | undefined): void {
  runtimePrivacyConfig = config ? { ...config } : {};
}

export function setTrackedFocusedWindowId(windowId: number | null): void {
  trackedFocusedWindowId = windowId;
}

export function getTrackedFocusedWindowId(): number | null {
  return trackedFocusedWindowId;
}

export async function refreshContainerCache(): Promise<void> {
  if (!ext.contextualIdentities?.query) return;
  try {
    const list = await ext.contextualIdentities.query({});
    containerCache.clear();
    for (const item of list) {
      if (item?.cookieStoreId) {
        containerCache.set(item.cookieStoreId, item);
      }
    }
  } catch {
    // contextualIdentities may be disabled or unsupported on this browser.
  }
}

export function initContainerCache(): void {
  if (containerCacheInitialized) return;
  containerCacheInitialized = true;
  if (!ext.contextualIdentities?.query) return;

  void refreshContainerCache();

  ext.contextualIdentities.onCreated?.addListener(({ contextualIdentity }) => {
    if (contextualIdentity?.cookieStoreId) {
      containerCache.set(contextualIdentity.cookieStoreId, contextualIdentity);
    }
  });

  ext.contextualIdentities.onUpdated?.addListener(({ contextualIdentity }) => {
    if (contextualIdentity?.cookieStoreId) {
      containerCache.set(contextualIdentity.cookieStoreId, contextualIdentity);
    }
  });

  ext.contextualIdentities.onRemoved?.addListener(({ contextualIdentity }) => {
    if (contextualIdentity?.cookieStoreId) {
      containerCache.delete(contextualIdentity.cookieStoreId);
    }
  });
}

export function getContainerName(cookieStoreId: string | undefined): string | undefined {
  if (!cookieStoreId) return undefined;
  return containerCache.get(cookieStoreId)?.name;
}

export function listContainers(): ContextualIdentity[] {
  return Array.from(containerCache.values());
}

export async function resolveContainerByName(
  name: string,
): Promise<{ match: ContextualIdentity | null; available: string[] }> {
  const wanted = name.trim().toLowerCase();
  if (!wanted) {
    return { match: null, available: listContainers().map((c) => c.name) };
  }

  let match = listContainers().find((c) => c.name.trim().toLowerCase() === wanted) ?? null;
  if (!match) {
    await refreshContainerCache();
    match = listContainers().find((c) => c.name.trim().toLowerCase() === wanted) ?? null;
  }

  return {
    match,
    available: listContainers().map((c) => c.name),
  };
}

export function normalizeTab(
  tab: chrome.tabs.Tab,
  browser: BrowserKind,
  options: { visible?: boolean } = {},
): TabInfo {
  const url = (tab.url || tab.pendingUrl || "").trim();
  const title = (tab.title || "").trim();
  const extTab = tab as chrome.tabs.Tab & {
    lastAccessed?: number;
    cookieStoreId?: string;
    groupId?: number;
  };
  const cookieStoreId =
    typeof extTab.cookieStoreId === "string" &&
    extTab.cookieStoreId.length > 0 &&
    extTab.cookieStoreId !== "firefox-default"
      ? extTab.cookieStoreId
      : undefined;
  const containerName = getContainerName(cookieStoreId);

  return {
    id: tab.id ?? -1,
    windowId: tab.windowId ?? -1,
    url,
    title,
    active: Boolean(tab.active),
    ...(options.visible !== undefined ? { visible: options.visible } : {}),
    pinned: Boolean(tab.pinned),
    incognito: Boolean(tab.incognito),
    isHttp: isHttpUrl(url),
    discarded: Boolean(tab.discarded),
    audible: Boolean(tab.audible),
    muted: Boolean(tab.mutedInfo?.muted),
    ...(typeof tab.status === "string" ? { status: tab.status } : {}),
    ...(typeof extTab.groupId === "number" ? { groupId: extTab.groupId } : {}),
    ...(cookieStoreId ? { containerId: cookieStoreId } : {}),
    ...(containerName ? { containerName } : {}),
    browser,
    ...(typeof extTab.lastAccessed === "number" ? { lastAccessed: extTab.lastAccessed } : {}),
  };
}

export function toActiveTabSummary(tab: TabInfo | null): ActiveTabSummary | null {
  if (!tab) return null;
  const cfg = getPrivacyConfig();
  if (!isInspectableTab(tab, cfg)) return null;
  return {
    id: tab.id,
    windowId: tab.windowId,
    url: sanitizeAmbientUrl(tab.url, cfg),
    title: tab.title,
  };
}

export async function getActiveTab(
  browser: BrowserKind,
  options: { focusedWindowId?: number | null } = {},
): Promise<TabInfo | null> {
  const cfg = getPrivacyConfig();
  const windowId =
    options.focusedWindowId !== undefined ? options.focusedWindowId : trackedFocusedWindowId;

  let tabs: chrome.tabs.Tab[] = [];
  if (typeof windowId === "number" && windowId >= 0) {
    try {
      tabs = await ext.tabs.query({ active: true, windowId });
    } catch {
      tabs = [];
    }
  }

  if (tabs.length === 0) {
    try {
      tabs = await ext.tabs.query({ active: true, lastFocusedWindow: true });
    } catch {
      tabs = [];
    }
  }

  // Strictly no cross-window fallback: if focused window has no active tab, or the active
  // tab is incognito / non-HTTP / denylisted, return null immediately.
  const active = tabs.find((t) => typeof t.id === "number" && t.id >= 0);
  if (!active) return null;
  if (!isInspectableTab(active, cfg)) return null;

  return normalizeTab(active, browser, { visible: true });
}

async function checkTabVisibilityState(tabId: number, timeoutMs = 1500): Promise<boolean> {
  try {
    const execPromise = ext.scripting.executeScript({
      target: { tabId },
      func: () => document.visibilityState === "visible",
    });
    const timeoutPromise = new Promise<null>((resolve) =>
      setTimeout(() => resolve(null), timeoutMs),
    );
    const results = await Promise.race([execPromise, timeoutPromise]);
    if (!Array.isArray(results) || results.length === 0) return false;
    return results[0]?.result === true;
  } catch {
    return false;
  }
}

export async function getVisibleTabs(
  browser: BrowserKind,
  options: { focusedWindowId?: number | null } = {},
): Promise<TabInfo[]> {
  const cfg = getPrivacyConfig();
  let targetWindow: chrome.windows.Window | null = null;
  const preferredWinId =
    options.focusedWindowId !== undefined ? options.focusedWindowId : trackedFocusedWindowId;

  if (typeof preferredWinId === "number" && preferredWinId >= 0) {
    try {
      targetWindow = await ext.windows.get(preferredWinId);
    } catch {
      targetWindow = null;
    }
  }
  if (!targetWindow) {
    try {
      targetWindow = await ext.windows.getLastFocused();
    } catch {
      targetWindow = null;
    }
  }
  if (!targetWindow || targetWindow.incognito || typeof targetWindow.id !== "number") {
    return [];
  }

  const windowTabs = await ext.tabs.query({ windowId: targetWindow.id });
  const candidates = windowTabs.filter(
    (t) => typeof t.id === "number" && t.id >= 0 && isInspectableTab(t, cfg),
  );

  const checks = await Promise.all(
    candidates.map(async (tab): Promise<TabInfo | null> => {
      if (tab.active) {
        return normalizeTab(tab, browser, { visible: true });
      }
      if (tab.discarded) {
        return null;
      }
      const isVisible = await checkTabVisibilityState(tab.id!);
      return isVisible ? normalizeTab(tab, browser, { visible: true }) : null;
    }),
  );

  const visible = checks.filter((t): t is TabInfo => t !== null);
  visible.sort((a, b) => (a.active === b.active ? a.id - b.id : a.active ? -1 : 1));
  return visible;
}

export function sortPinnedTabs(tabs: PinnedTabInfo[]): PinnedTabInfo[] {
  const bucketOf = (tab: PinnedTabInfo): number => {
    if (tab.isActiveSpace && !tab.isEssential) return 0;
    if (tab.isEssential) return 1;
    return 2;
  };
  return [...tabs].sort((a, b) => {
    const ba = bucketOf(a);
    const bb = bucketOf(b);
    if (ba !== bb) return ba - bb;
    const sa = a.spaceOrder ?? Number.MAX_SAFE_INTEGER;
    const sb = b.spaceOrder ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    const oa = a.orderIndex ?? a.id;
    const ob = b.orderIndex ?? b.id;
    return oa - ob;
  });
}

export async function listPinnedTabs(browser: BrowserKind): Promise<PinnedTabInfo[]> {
  if (ext.zenTabs?.listPinned) {
    try {
      const res = await ext.zenTabs.listPinned();
      const raw = Array.isArray(res?.tabs) ? res.tabs : [];
      return sortPinnedTabs(raw.map((t) => ({ ...t, browser })));
    } catch {
      // Fall back to standard WebExtension tabs.query below if experiment API fails.
    }
  }

  const tabs = await ext.tabs.query({ pinned: true });
  const mapped: PinnedTabInfo[] = tabs
    .filter((t) => typeof t.id === "number" && t.id >= 0 && !t.incognito)
    .map((t, idx) => {
      const norm = normalizeTab(t, browser);
      return {
        id: norm.id,
        windowId: norm.windowId,
        browser,
        label: norm.title || norm.url || "Untitled Pinned Tab",
        title: norm.title,
        url: norm.url,
        active: norm.active,
        discarded: norm.discarded,
        isEssential: false,
        ...(norm.containerName ? { spaceName: norm.containerName } : {}),
        orderIndex: idx,
      };
    });
  return sortPinnedTabs(mapped);
}

export async function focusTabById(tabId: number): Promise<void> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) {
    throw new RpcErrorWithCode("INVALID_PARAMS", "tabId must be a non-negative integer");
  }

  if (ext.zenTabs?.focusTab) {
    const res = await ext.zenTabs.focusTab(tabId);
    if (res?.ok) {
      return;
    }
    throw new RpcErrorWithCode("TAB_NOT_FOUND", res?.error || `Could not focus tab ${tabId}`);
  }

  let tab: chrome.tabs.Tab;
  try {
    tab = await ext.tabs.get(tabId);
  } catch {
    throw new RpcErrorWithCode("TAB_NOT_FOUND", `Tab ${tabId} not found`);
  }
  await ext.tabs.update(tabId, { active: true });
  if (typeof tab.windowId === "number" && tab.windowId >= 0) {
    try {
      await ext.windows.update(tab.windowId, { focused: true });
    } catch {
      // Focusing window may be restricted by platform WM; tab activation still succeeded.
    }
  }
}

export const coreFeature: FeatureModule = {
  name: "core",
  methods: {
    ping: (_params, ctx) => ({
      ok: true,
      ...ctx.getMeta(),
    }),

    "tabs.active": async (_params, ctx) => {
      const tab = await getActiveTab(ctx.getMeta().browser);
      return { tab };
    },

    "tabs.list": async (_params, ctx) => {
      const browser = ctx.getMeta().browser;
      const tabs = await ext.tabs.query({});
      return {
        tabs: tabs
          .filter((t) => typeof t.id === "number" && t.id >= 0 && !t.incognito)
          .map((t) => normalizeTab(t, browser)),
      };
    },

    "tabs.visible": async (_params, ctx) => {
      const tabs = await getVisibleTabs(ctx.getMeta().browser);
      return { tabs };
    },

    "tabs.listPinned": async (_params, ctx) => {
      const tabs = await listPinnedTabs(ctx.getMeta().browser);
      return { tabs };
    },

    "tabs.focus": async (params) => {
      const tabId = Number(params.tabId);
      await focusTabById(tabId);
      return { ok: true, tabId };
    },
  },
};
