"use strict";

/* global ExtensionAPI, Services, ChromeUtils */

const { ExtensionParent } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionParent.sys.mjs"
);

function getTrackers() {
  const apiGlobal = ExtensionParent?.apiManager?.global;
  return {
    tabTracker: apiGlobal?.tabTracker || null,
    windowTracker: apiGlobal?.windowTracker || null,
  };
}

function extractFolderNames(tab) {
  const names = [];
  const seen = new Set();
  let group = tab?.group || null;
  let depth = 0;

  while (group && !seen.has(group) && depth < 16) {
    seen.add(group);
    depth++;
    const isSplitView = Boolean(group.hasAttribute?.("split-view-group"));
    if (group.isZenFolder && !isSplitView) {
      const folderName = (
        typeof group.name === "string"
          ? group.name
          : typeof group.label === "string"
            ? group.label
            : ""
      ).trim();
      if (folderName) {
        names.unshift(folderName);
      }
    }
    group = group.group || null;
  }
  return names;
}

function resolveTabUrl(tab, isPending, getLazyTabValue) {
  const liveUrl = (tab.linkedBrowser?.currentURI?.spec || "").trim();
  const initialUrl = (tab._zenPinnedInitialState?.entry?.url || "").trim();
  let lazyUrl = "";
  if (typeof getLazyTabValue === "function") {
    try {
      lazyUrl = (getLazyTabValue(tab, "url") || "").trim();
    } catch {
      lazyUrl = "";
    }
  }

  const isPlaceholder =
    !liveUrl ||
    (isPending && (liveUrl === "about:blank" || liveUrl === "about:newtab"));

  if (!isPlaceholder) {
    return liveUrl;
  }
  return initialUrl || lazyUrl || liveUrl;
}

function resolvePageTitle(tab, customLabel, tabLabel, getLazyTabValue) {
  const liveTitle = (tab.linkedBrowser?.contentTitle || "").trim();
  const initialTitle = (tab._zenPinnedInitialState?.entry?.title || "").trim();
  let lazyTitle = "";
  if (typeof getLazyTabValue === "function") {
    try {
      lazyTitle = (getLazyTabValue(tab, "title") || "").trim();
    } catch {
      lazyTitle = "";
    }
  }

  const candidates = [liveTitle, initialTitle, lazyTitle];
  if (!customLabel) {
    candidates.push(tabLabel);
  }
  for (const candidate of candidates) {
    if (candidate) {
      return candidate;
    }
  }
  return "";
}

function isPrivateWindow(win) {
  try {
    return Boolean(
      win?.document?.documentElement?.hasAttribute?.("privatebrowsingmode") ||
        win?.PrivateBrowsingUtils?.isWindowPrivate?.(win)
    );
  } catch {
    return false;
  }
}

function collectPinnedTabsFromWindow(win, trackers) {
  if (!win || win.closed || isPrivateWindow(win)) {
    return [];
  }

  const workspacesApi = win.gZenWorkspaces;
  const browserApi = win.gBrowser;
  const workspaces =
    workspacesApi && typeof workspacesApi.getWorkspaces === "function"
      ? workspacesApi.getWorkspaces() || []
      : [];
  const workspacesById = new Map(
    workspaces.map((ws, idx) => [ws.uuid, { ...ws, _order: idx }])
  );
  const activeWorkspaceId = workspacesApi?.activeWorkspace || null;
  const containerSpecificEssentials = Boolean(
    workspacesApi?.containerSpecificEssentials
  );
  const selectedTab = browserApi?.selectedTab || null;
  const getLazyTabValue =
    win.SessionStore && typeof win.SessionStore.getLazyTabValue === "function"
      ? (tab, key) => win.SessionStore.getLazyTabValue(tab, key)
      : null;

  const rawTabs =
    workspacesApi && Array.isArray(workspacesApi.allStoredTabs)
      ? workspacesApi.allStoredTabs
      : Array.from(browserApi?.tabs || []);

  const windowId = trackers.windowTracker?.getId?.(win) ?? -1;
  const seen = new Set();
  const records = [];

  for (const tab of rawTabs) {
    if (!tab || seen.has(tab) || tab.closing || !tab.pinned) {
      continue;
    }
    seen.add(tab);
    if (tab.hasAttribute?.("zen-empty-tab")) {
      continue;
    }

    const tabId = trackers.tabTracker?.getId?.(tab);
    if (typeof tabId !== "number" || tabId < 0) {
      continue;
    }

    const isEssential = Boolean(tab.hasAttribute?.("zen-essential"));
    const isPending = Boolean(tab.hasAttribute?.("pending"));
    const isSelected = Boolean(selectedTab && tab === selectedTab);

    let workspaceId = null;
    let workspace = null;
    if (isEssential) {
      if (containerSpecificEssentials) {
        const containerAttr = tab.parentNode?.getAttribute?.("container");
        const containerId = Number.parseInt(containerAttr, 10);
        if (!Number.isNaN(containerId)) {
          workspace =
            workspaces.find(
              ws => (Number(ws.containerTabId) || 0) === containerId
            ) || null;
          workspaceId = workspace?.uuid || null;
        }
      }
    } else {
      workspaceId = tab.getAttribute?.("zen-workspace-id") || null;
      workspace = workspaceId ? workspacesById.get(workspaceId) || null : null;
    }

    const customLabel =
      typeof tab.zenStaticLabel === "string" ? tab.zenStaticLabel.trim() : "";
    const tabLabel = typeof tab.label === "string" ? tab.label.trim() : "";
    const url = resolveTabUrl(tab, isPending, getLazyTabValue);
    const title = resolvePageTitle(tab, customLabel, tabLabel, getLazyTabValue);
    const label = customLabel || tabLabel || title || url || "Untitled Pinned Tab";

    const folderNames = extractFolderNames(tab);
    const folderPath = folderNames.join(" / ");

    let spaceName = "";
    let spaceIcon = "";
    let spaceOrder = Number.MAX_SAFE_INTEGER;
    let isActiveSpace = false;

    if (isEssential) {
      spaceName = workspace?.name ? `${workspace.name} · Essential` : "Essentials";
      spaceIcon = typeof workspace?.icon === "string" ? workspace.icon : "";
      spaceOrder = -1;
      isActiveSpace = workspace ? workspace.uuid === activeWorkspaceId : true;
    } else if (workspace) {
      spaceName = workspace.name || "Space";
      spaceIcon = typeof workspace.icon === "string" ? workspace.icon : "";
      spaceOrder =
        typeof workspace._order === "number"
          ? workspace._order
          : workspaces.findIndex(ws => ws.uuid === workspace.uuid);
      isActiveSpace = workspace.uuid === activeWorkspaceId;
    } else if (workspaces.length === 0) {
      spaceName = "Pinned";
      isActiveSpace = true;
    }

    const rec = {
      id: tabId,
      windowId,
      label,
      title,
      url,
      active: isSelected,
      discarded: isPending,
      isEssential,
      isActiveSpace,
      spaceOrder,
      orderIndex: records.length,
    };
    if (customLabel) rec.customLabel = customLabel;
    if (workspaceId) rec.spaceId = workspaceId;
    if (spaceName) rec.spaceName = spaceName;
    if (spaceIcon) rec.spaceIcon = spaceIcon;
    if (folderPath) rec.folderPath = folderPath;

    records.push(rec);
  }

  return records;
}

this.zenTabs = class extends ExtensionAPI {
  getAPI() {
    return {
      zenTabs: {
        async listPinned() {
          const trackers = getTrackers();
          const all = [];
          const seenIds = new Set();

          const windows = Services.wm.getEnumerator("navigator:browser");
          while (windows.hasMoreElements()) {
            const win = windows.getNext();
            for (const rec of collectPinnedTabsFromWindow(win, trackers)) {
              if (seenIds.has(rec.id)) {
                continue;
              }
              seenIds.add(rec.id);
              all.push(rec);
            }
          }

          return { tabs: all };
        },

        async focusTab(tabId) {
          const { tabTracker } = getTrackers();
          const tab = tabTracker?.getTab?.(tabId, null);
          if (!tab || tab.closing) {
            return { ok: false, error: `Tab ${tabId} not found or closing` };
          }

          const win = tab.ownerGlobal || tab.documentGlobal;
          if (!win || win.closed) {
            return { ok: false, error: `Window for tab ${tabId} is closed` };
          }

          try {
            if (
              win.gZenWorkspaces &&
              typeof win.gZenWorkspaces.switchTabIfNeeded === "function"
            ) {
              await win.gZenWorkspaces.switchTabIfNeeded(tab);
            } else if (win.gBrowser) {
              win.gBrowser.selectedTab = tab;
            }
          } catch (err) {
            if (win.gBrowser && !tab.closing) {
              win.gBrowser.selectedTab = tab;
            } else {
              return {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }

          try {
            win.focus();
            tab.scrollIntoView?.({ block: "nearest" });
            win.gBrowser?.selectedBrowser?.focus();
          } catch {
            // Focus calls can throw if the OS denies raising the window; tab switch still succeeded.
          }

          return { ok: true };
        },
      },
    };
  }
};
