import { type BrowserKind, type TabInfo, isHttpUrl } from "../../shared/protocol";
import { ext } from "../compat";
import type { FeatureModule } from "../router";

export function normalizeTab(tab: chrome.tabs.Tab, browser: BrowserKind): TabInfo {
  const url = (tab.url || tab.pendingUrl || "").trim();
  const title = (tab.title || "").trim();
  const rawLastAccessed = (tab as chrome.tabs.Tab & { lastAccessed?: number }).lastAccessed;
  return {
    id: tab.id ?? -1,
    windowId: tab.windowId ?? -1,
    url,
    title,
    active: Boolean(tab.active),
    pinned: Boolean(tab.pinned),
    incognito: Boolean(tab.incognito),
    isHttp: isHttpUrl(url),
    browser,
    ...(typeof rawLastAccessed === "number" ? { lastAccessed: rawLastAccessed } : {}),
  };
}

export async function getActiveTab(browser: BrowserKind): Promise<TabInfo | null> {
  // Prefer the currently focused / last-focused normal browser window.
  let tabs = await ext.tabs.query({ active: true, lastFocusedWindow: true });
  if (tabs.length === 0) {
    tabs = await ext.tabs.query({ active: true, currentWindow: true });
  }
  if (tabs.length === 0) {
    tabs = await ext.tabs.query({ active: true });
  }
  if (tabs.length === 0) return null;

  // When multiple windows exist, prefer the active tab with the most recent access or HTTP URL.
  const normalized = tabs
    .filter((t) => typeof t.id === "number" && t.id >= 0)
    .map((t) => normalizeTab(t, browser));

  if (normalized.length === 0) return null;
  if (normalized.length === 1) return normalized[0] ?? null;

  normalized.sort((a, b) => {
    if (a.isHttp !== b.isHttp) return a.isHttp ? -1 : 1;
    return (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
  });
  return normalized[0] ?? null;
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
          .filter((t) => typeof t.id === "number" && t.id >= 0)
          .map((t) => normalizeTab(t, browser)),
      };
    },
  },
};
