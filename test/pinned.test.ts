import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

interface MockTab {
  pinned: boolean;
  closing: boolean;
  zenStaticLabel?: string;
  label: string;
  group: unknown;
  ownerGlobal?: unknown;
  linkedBrowser: {
    currentURI: { spec: string } | null;
    contentTitle: string;
  };
  _zenPinnedInitialState?: {
    entry?: { url?: string; title?: string };
  };
  parentNode: {
    getAttribute: (key: string) => string | null;
  };
  hasAttribute: (key: string) => boolean;
  getAttribute: (key: string) => string | null;
  scrollIntoView: () => void;
}

function makeTab(opts: {
  pinned?: boolean;
  closing?: boolean;
  zenStaticLabel?: string;
  label?: string;
  attrs?: Record<string, string>;
  parentAttrs?: Record<string, string>;
  url?: string;
  contentTitle?: string;
  initialEntry?: { url?: string; title?: string };
  group?: unknown;
  ownerGlobal?: unknown;
} = {}): MockTab {
  const attrs = new Map(Object.entries(opts.attrs ?? {}));
  const parentAttrs = new Map(Object.entries(opts.parentAttrs ?? {}));
  return {
    pinned: opts.pinned ?? true,
    closing: opts.closing ?? false,
    zenStaticLabel: opts.zenStaticLabel,
    label: opts.label ?? "",
    group: opts.group ?? null,
    ownerGlobal: opts.ownerGlobal,
    linkedBrowser: {
      currentURI: opts.url ? { spec: opts.url } : null,
      contentTitle: opts.contentTitle ?? "",
    },
    _zenPinnedInitialState: opts.initialEntry ? { entry: opts.initialEntry } : undefined,
    parentNode: {
      getAttribute: (k) => (parentAttrs.has(k) ? parentAttrs.get(k)! : null),
    },
    hasAttribute: (k) => attrs.has(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k)! : null),
    scrollIntoView: () => {},
  };
}

function makeFolder(name: string, parent: unknown = null, splitView = false) {
  return {
    isZenFolder: !splitView,
    name,
    group: parent,
    hasAttribute: (k: string) => splitView && k === "split-view-group",
  };
}

function loadZenTabsExperiment(opts: {
  windows: unknown[];
  tabIdMap: Map<unknown, number>;
  windowIdMap: Map<unknown, number>;
  placesFavicons?: Map<string, { rawData: Uint8Array; mimeType: string }>;
  writtenFiles?: Map<string, Uint8Array>;
}) {
  const apiPath = path.resolve(import.meta.dir, "../src/extension/experiment/zen-tabs-api.js");
  const source = readFileSync(apiPath, "utf8");
  const reverseTabs = new Map<number, unknown>();
  for (const [tab, id] of opts.tabIdMap.entries()) {
    reverseTabs.set(id, tab);
  }
  const written = opts.writtenFiles ?? new Map<string, Uint8Array>();

  class MockExtensionAPI {}

  const sandbox: Record<string, unknown> = {
    ExtensionAPI: MockExtensionAPI,
    URL,
    Cc: {
      "@mozilla.org/process/environment;1": {
        getService: () => ({ get: (k: string) => (k === "XDG_CACHE_HOME" ? "/tmp/test-cache" : "") }),
      },
    },
    Ci: { nsIEnvironment: {}, nsIFile: {} },
    PathUtils: {
      join: (...parts: string[]) => parts.join("/"),
    },
    IOUtils: {
      makeDirectory: async () => {},
      exists: async (p: string) => written.has(p),
      write: async (p: string, bytes: Uint8Array) => {
        written.set(p, bytes);
      },
    },
    ChromeUtils: {
      importESModule: (spec: string) => {
        if (spec.includes("PlacesUtils")) {
          return {
            PlacesUtils: {
              favicons: {
                getFaviconForPage: async (uri: { spec: string }) =>
                  opts.placesFavicons?.get(uri.spec) ?? null,
              },
            },
          };
        }
        return {
          ExtensionParent: {
            apiManager: {
              global: {
                tabTracker: {
                  getId: (t: unknown) => opts.tabIdMap.get(t) ?? -1,
                  getTab: (id: number, fallback: unknown) => reverseTabs.get(id) ?? fallback,
                },
                windowTracker: {
                  getId: (w: unknown) => opts.windowIdMap.get(w) ?? -1,
                },
              },
            },
          },
        };
      },
    },
    Services: {
      io: {
        newURI: (spec: string) => ({ spec, prePath: new URL(spec).origin }),
      },
      dirsvc: {
        get: () => ({ path: "/tmp/test-home" }),
      },
      wm: {
        getEnumerator: () => {
          let i = 0;
          return {
            hasMoreElements: () => i < opts.windows.length,
            getNext: () => opts.windows[i++],
          };
        },
      },
    },
  };

  vm.runInNewContext(source, sandbox);
  const Ctor = sandbox.zenTabs as new () => {
    getAPI: () => {
      zenTabs: {
        listPinned: () => Promise<{ tabs: Array<Record<string, unknown>> }>;
        focusTab: (tabId: number) => Promise<{ ok: boolean; error?: string }>;
      };
    };
  };
  return new Ctor().getAPI().zenTabs;
}

describe("zenTabs experiment API", () => {
  test("lists custom-named pins, essentials, nested folders, and unloaded tabs across all spaces while skipping private/unpinned/empty tabs", async () => {
    const workspaces = [
      { uuid: "ws-personal", name: "Personal", icon: "🏠", containerTabId: 0 },
      { uuid: "ws-work", name: "Work", icon: "💼", containerTabId: 7 },
    ];

    const rootFolder = makeFolder("Engineering");
    const subFolder = makeFolder("Runbooks", rootFolder);
    const splitInside = makeFolder("split", subFolder, true);

    const switchedTabs: unknown[] = [];
    let windowFocused = false;
    let browserFocused = false;

    const mainWin: Record<string, unknown> = {
      closed: false,
      document: { documentElement: { hasAttribute: () => false } },
      focus: () => {
        windowFocused = true;
      },
    };

    const renamedPin = makeTab({
      zenStaticLabel: "Sprint Board",
      label: "Sprint Board",
      url: "https://linear.app/meetovo/active",
      contentTitle: "Active Cycle — Linear",
      attrs: { "zen-workspace-id": "ws-work" },
      ownerGlobal: mainWin,
    });

    const unloadedFolderPin = makeTab({
      zenStaticLabel: "On-Call Playbook",
      label: "On-Call Playbook",
      url: "about:blank",
      attrs: { "zen-workspace-id": "ws-work", pending: "true" },
      initialEntry: {
        url: "https://docs.meetovo.dev/runbooks/oncall",
        title: "Incident Response",
      },
      group: splitInside,
      ownerGlobal: mainWin,
    });

    const essentialTab = makeTab({
      label: "Fastmail",
      url: "https://app.fastmail.com/",
      contentTitle: "Inbox — Fastmail",
      attrs: { "zen-essential": "true" },
      parentAttrs: { container: "0" },
      ownerGlobal: mainWin,
    });

    const normalTab = makeTab({
      pinned: false,
      label: "Unpinned Tab",
      url: "https://example.com/",
      attrs: { "zen-workspace-id": "ws-personal" },
      ownerGlobal: mainWin,
    });

    const emptyTab = makeTab({
      pinned: true,
      attrs: { "zen-empty-tab": "true", "zen-workspace-id": "ws-personal" },
      ownerGlobal: mainWin,
    });

    mainWin.gZenWorkspaces = {
      activeWorkspace: "ws-personal",
      containerSpecificEssentials: false,
      getWorkspaces: () => workspaces,
      allStoredTabs: [essentialTab, renamedPin, unloadedFolderPin, normalTab, emptyTab],
      switchTabIfNeeded: async (tab: unknown) => {
        switchedTabs.push(tab);
      },
    };
    mainWin.gBrowser = {
      selectedTab: essentialTab,
      selectedBrowser: {
        focus: () => {
          browserFocused = true;
        },
      },
      tabs: [],
    };

    const privateWin = {
      closed: false,
      document: { documentElement: { hasAttribute: (k: string) => k === "privatebrowsingmode" } },
      gZenWorkspaces: {
        activeWorkspace: "ws-priv",
        getWorkspaces: () => [{ uuid: "ws-priv", name: "Private" }],
        allStoredTabs: [
          makeTab({
            zenStaticLabel: "Secret Pin",
            url: "https://secret.example/",
            attrs: { "zen-workspace-id": "ws-priv" },
          }),
        ],
      },
    };

    const tabIdMap = new Map<unknown, number>([
      [essentialTab, 10],
      [renamedPin, 11],
      [unloadedFolderPin, 12],
      [normalTab, 13],
      [emptyTab, 14],
    ]);
    const windowIdMap = new Map<unknown, number>([[mainWin, 1]]);

    const writtenFiles = new Map<string, Uint8Array>();
    // Build a minimal valid ICO wrapping an embedded 32x32 PNG so we verify ICO->PNG unwrapping
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const fakeIco = new Uint8Array(6 + 16 + fakePng.length);
    fakeIco[2] = 1; // ICO type
    fakeIco[4] = 1; // 1 entry
    fakeIco[6] = 32; // width
    fakeIco[7] = 32; // height
    fakeIco[14] = fakePng.length; // size (LE)
    fakeIco[18] = 22; // image offset = 6 + 16
    fakeIco.set(fakePng, 22);

    const placesFavicons = new Map<string, { rawData: Uint8Array; mimeType: string }>([
      ["https://docs.meetovo.dev/", { rawData: fakeIco, mimeType: "image/x-icon" }],
    ]);
    (renamedPin as unknown as { image: string }).image = "data:image/png;base64,iVBORw0KGgo=";

    const api = loadZenTabsExperiment({
      windows: [mainWin, privateWin],
      tabIdMap,
      windowIdMap,
      placesFavicons,
      writtenFiles,
    });

    const { tabs } = await api.listPinned();
    expect(tabs).toHaveLength(3);

    const byId = new Map(tabs.map((t) => [t.id, t]));
    expect(byId.get(10)).toMatchObject({
      id: 10,
      windowId: 1,
      label: "Fastmail",
      spaceName: "Essentials",
      isEssential: true,
      active: true,
      discarded: false,
    });
    expect(byId.get(11)).toMatchObject({
      id: 11,
      label: "Sprint Board",
      customLabel: "Sprint Board",
      title: "Active Cycle — Linear",
      url: "https://linear.app/meetovo/active",
      spaceName: "Work",
      isActiveSpace: false,
      isEssential: false,
    });
    expect(String(byId.get(11)?.iconPath)).toMatch(
      /^\/tmp\/test-cache\/nixos-browser-integration\/favicons\/[0-9a-f]{16}\.png$/,
    );
    expect(byId.get(12)).toMatchObject({
      id: 12,
      label: "On-Call Playbook",
      customLabel: "On-Call Playbook",
      title: "Incident Response",
      url: "https://docs.meetovo.dev/runbooks/oncall",
      folderPath: "Engineering / Runbooks",
      discarded: true,
    });
    // Unloaded tab fell back to origin favicon via PlacesUtils
    expect(String(byId.get(12)?.iconPath)).toMatch(
      /^\/tmp\/test-cache\/nixos-browser-integration\/favicons\/[0-9a-f]{16}\.png$/,
    );
    expect(writtenFiles.size).toBe(2);

    const focusRes = await api.focusTab(12);
    expect(focusRes).toEqual({ ok: true });
    expect(switchedTabs).toEqual([unloadedFolderPin]);
    expect(windowFocused).toBe(true);
    expect(browserFocused).toBe(true);

    const missingRes = await api.focusTab(999);
    expect(missingRes.ok).toBe(false);
  });
});
