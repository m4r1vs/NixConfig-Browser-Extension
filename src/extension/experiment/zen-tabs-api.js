"use strict";

/* global ExtensionAPI, Services, ChromeUtils, Cc, Ci, IOUtils, PathUtils */

const { ExtensionParent } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionParent.sys.mjs"
);

let cachedPlacesUtils = undefined;
function getPlacesUtils() {
  if (cachedPlacesUtils !== undefined) {
    return cachedPlacesUtils;
  }
  try {
    ({ PlacesUtils: cachedPlacesUtils } = ChromeUtils.importESModule(
      "resource://gre/modules/PlacesUtils.sys.mjs"
    ));
  } catch {
    cachedPlacesUtils = null;
  }
  return cachedPlacesUtils;
}

function getTrackers() {
  const apiGlobal = ExtensionParent?.apiManager?.global;
  return {
    tabTracker: apiGlobal?.tabTracker || null,
    windowTracker: apiGlobal?.windowTracker || null,
  };
}

const MIME_TO_EXT = {
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const B64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

function decodeBase64ToBytes(b64) {
  const clean = b64.replace(/[\r\n\s]+/g, "");
  if (!clean) return null;
  const len = clean.length;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  const outLen = Math.floor((len * 3) / 4) - padding;
  if (outLen <= 0) return null;
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? B64_LOOKUP[c0] : -1;
    const v1 = c1 < 128 ? B64_LOOKUP[c1] : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? B64_LOOKUP[c2] : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? B64_LOOKUP[c3] : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outIdx < outLen) out[outIdx++] = (triple >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

function encodeUtf8Bytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(++i);
      code = 0x10000 + (((code & 0x3ff) << 10) | (low & 0x3ff));
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

function decodeDataImageUri(uri) {
  if (typeof uri !== "string") return null;
  const m = uri.match(/^data:(image\/[a-z0-9.+-]+)((?:;[^,]*)?),([\s\S]*)$/i);
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) return null;
  const params = (m[2] || "").toLowerCase();
  const payload = m[3] || "";
  if (!payload) return null;
  const bytes = params.includes(";base64")
    ? decodeBase64ToBytes(payload)
    : encodeUtf8Bytes(decodeURIComponent(payload));
  if (!bytes || bytes.byteLength === 0) return null;
  return { bytes, ext };
}

function hashBytesHex(bytes) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

let faviconCacheDir = null;
let faviconCacheDirReady = false;
const iconPathByKey = new Map();
const writtenIconPaths = new Set();

async function ensureFaviconCacheDir() {
  if (faviconCacheDirReady && faviconCacheDir) {
    return faviconCacheDir;
  }
  if (typeof IOUtils === "undefined" || typeof PathUtils === "undefined") {
    return null;
  }
  try {
    let base = "";
    try {
      const env = Cc["@mozilla.org/process/environment;1"].getService(
        Ci.nsIEnvironment
      );
      base = env.get("XDG_CACHE_HOME") || "";
    } catch {
      base = "";
    }
    if (!base) {
      const home = Services.dirsvc.get("Home", Ci.nsIFile).path;
      base = PathUtils.join(home, ".cache");
    }
    const dir = PathUtils.join(base, "nixos-browser-integration", "favicons");
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    faviconCacheDir = dir;
    faviconCacheDirReady = true;
    return dir;
  } catch {
    return null;
  }
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function extractBestPngFromIco(bytes) {
  if (
    !bytes ||
    bytes.length < 6 ||
    bytes[0] !== 0 ||
    bytes[1] !== 0 ||
    bytes[2] !== 1 ||
    bytes[3] !== 0
  ) {
    return null;
  }
  const count = bytes[4] | (bytes[5] << 8);
  let best = null;
  let bestScore = Infinity;

  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    if (off + 16 > bytes.length) break;
    const width = bytes[off] || 256;
    const size =
      (bytes[off + 8] |
        (bytes[off + 9] << 8) |
        (bytes[off + 10] << 16) |
        (bytes[off + 11] << 24)) >>>
      0;
    const imgOff =
      (bytes[off + 12] |
        (bytes[off + 13] << 8) |
        (bytes[off + 14] << 16) |
        (bytes[off + 15] << 24)) >>>
      0;
    if (size < 8 || imgOff + size > bytes.length) continue;

    let isPng = true;
    for (let k = 0; k < 8; k++) {
      if (bytes[imgOff + k] !== PNG_SIG[k]) {
        isPng = false;
        break;
      }
    }
    if (!isPng) continue;

    // Prefer smallest PNG >= 32px; otherwise largest PNG < 32px.
    const score = width >= 32 ? width - 32 : 1000 - width;
    if (score < bestScore) {
      bestScore = score;
      best = bytes.subarray(imgOff, imgOff + size);
    }
  }
  return best;
}

async function writeFaviconBytes(cacheDir, bytes, ext) {
  if (!cacheDir || !bytes || bytes.byteLength === 0 || !ext) {
    return "";
  }
  let finalBytes = bytes;
  let finalExt = ext;
  if (ext === "ico") {
    const extracted = extractBestPngFromIco(bytes);
    if (extracted) {
      finalBytes = extracted;
      finalExt = "png";
    }
  }
  const filePath = PathUtils.join(
    cacheDir,
    `${hashBytesHex(finalBytes)}.${finalExt}`
  );
  if (writtenIconPaths.has(filePath)) {
    return filePath;
  }
  try {
    if (!(await IOUtils.exists(filePath))) {
      await IOUtils.write(filePath, finalBytes);
    }
    writtenIconPaths.add(filePath);
    return filePath;
  } catch {
    return "";
  }
}

async function lookupPlacesFavicon(url) {
  const places = getPlacesUtils();
  if (!places?.favicons?.getFaviconForPage || !url || !/^https?:/i.test(url)) {
    return null;
  }
  const candidates = [];
  try {
    const pageUri = Services.io.newURI(url);
    candidates.push(pageUri);
    if (pageUri.prePath) {
      const originUrl = `${pageUri.prePath}/`;
      if (originUrl !== url) {
        candidates.push(Services.io.newURI(originUrl));
      }
    }
  } catch {
    return null;
  }

  for (const uri of candidates) {
    try {
      const fav = await places.favicons.getFaviconForPage(uri, 32);
      if (fav?.rawData?.length) {
        const mime = (fav.mimeType || "image/png").toLowerCase();
        const ext = MIME_TO_EXT[mime] || "png";
        return { bytes: new Uint8Array(fav.rawData), ext };
      }
      if (fav?.dataURI?.spec) {
        const decoded = decodeDataImageUri(fav.dataURI.spec);
        if (decoded) return decoded;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function resolveIconPath(tab, win, url, cacheDir) {
  if (!cacheDir) {
    return "";
  }

  const rawCandidates = [
    tab.zenStaticIcon,
    typeof win?.gBrowser?.getIcon === "function" ? win.gBrowser.getIcon(tab) : "",
    tab.image,
    tab._zenPinnedInitialState?.image,
  ];

  let directDataUri = "";
  for (const cand of rawCandidates) {
    if (typeof cand === "string" && cand.startsWith("data:image/")) {
      directDataUri = cand;
      break;
    }
  }

  const cacheKey = directDataUri || url;
  if (!cacheKey) {
    return "";
  }
  if (iconPathByKey.has(cacheKey)) {
    return iconPathByKey.get(cacheKey);
  }

  let decoded = directDataUri ? decodeDataImageUri(directDataUri) : null;
  if (!decoded && url) {
    decoded = await lookupPlacesFavicon(url);
  }
  if (!decoded) {
    return "";
  }

  const filePath = await writeFaviconBytes(cacheDir, decoded.bytes, decoded.ext);
  if (filePath) {
    iconPathByKey.set(cacheKey, filePath);
  }
  return filePath;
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

async function collectPinnedTabsFromWindow(win, trackers, cacheDir) {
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
  const entries = [];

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
      orderIndex: entries.length,
    };
    if (customLabel) rec.customLabel = customLabel;
    if (workspaceId) rec.spaceId = workspaceId;
    if (spaceName) rec.spaceName = spaceName;
    if (spaceIcon) rec.spaceIcon = spaceIcon;
    if (folderPath) rec.folderPath = folderPath;

    entries.push({ tab, url, rec });
  }

  if (cacheDir && entries.length > 0) {
    await Promise.all(
      entries.map(async ({ tab, url, rec }) => {
        const iconPath = await resolveIconPath(tab, win, url, cacheDir);
        if (iconPath) {
          rec.iconPath = iconPath;
        }
      })
    );
  }

  return entries.map(e => e.rec);
}

this.zenTabs = class extends ExtensionAPI {
  getAPI() {
    return {
      zenTabs: {
        async listPinned() {
          const trackers = getTrackers();
          const cacheDir = await ensureFaviconCacheDir();
          const all = [];
          const seenIds = new Set();

          const windows = Services.wm.getEnumerator("navigator:browser");
          const winList = [];
          while (windows.hasMoreElements()) {
            winList.push(windows.getNext());
          }

          for (const win of winList) {
            const list = await collectPinnedTabsFromWindow(
              win,
              trackers,
              cacheDir
            );
            for (const rec of list) {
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
