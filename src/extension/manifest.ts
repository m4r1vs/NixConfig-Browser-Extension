import {
  CHROMIUM_EXTENSION_ID,
  CHROMIUM_MANIFEST_KEY,
  EXTENSION_NAME,
  EXTENSION_VERSION,
  FIREFOX_ADDON_ID,
  LOOPBACK_CONTENT_MATCHES,
  NATIVE_HOST_NAME,
} from "../shared/constants";

const COMMON_PERMISSIONS = [
  "tabs",
  "scripting",
  "nativeMessaging",
  "alarms",
  "contextMenus",
  "history",
  "webRequest",
];

const FIREFOX_EXTRA_PERMISSIONS = ["contextualIdentities", "cookies"];

const COMMON_HOST_PERMISSIONS = ["http://*/*", "https://*/*", "<all_urls>"];

const COMMON_ICONS = {
  "16": "icons/icon-16.png",
  "48": "icons/icon-48.png",
  "128": "icons/icon-128.png",
};

const COMMON_ACTION = {
  default_title: EXTENSION_NAME,
  default_popup: "popup/popup.html",
  default_icon: COMMON_ICONS,
};

const COMMON_CONTENT_SCRIPTS = [
  {
    matches: [...LOOPBACK_CONTENT_MATCHES],
    js: ["content/localhost-hook.js"],
    run_at: "document_start",
    world: "MAIN",
  },
  {
    matches: [...LOOPBACK_CONTENT_MATCHES],
    js: ["content/localhost-relay.js"],
    run_at: "document_start",
    world: "ISOLATED",
  },
];

export function buildFirefoxManifest(): Record<string, unknown> {
  return {
    manifest_version: 3,
    name: EXTENSION_NAME,
    version: EXTENSION_VERSION,
    description:
      "General-purpose NixOS local integration bridge (active tab inspection, Defuddle extraction, read access, diagnostics, and declarative desktop actions).",
    icons: COMMON_ICONS,
    action: COMMON_ACTION,
    permissions: [...COMMON_PERMISSIONS, ...FIREFOX_EXTRA_PERMISSIONS],
    host_permissions: COMMON_HOST_PERMISSIONS,
    content_scripts: COMMON_CONTENT_SCRIPTS,
    background: {
      scripts: ["background.js"],
      type: "module",
    },
    experiment_apis: {
      zenTabs: {
        schema: "experiment/zen-tabs-schema.json",
        parent: {
          scopes: ["addon_parent"],
          script: "experiment/zen-tabs-api.js",
          paths: [["zenTabs"]],
        },
      },
    },
    browser_specific_settings: {
      gecko: {
        id: FIREFOX_ADDON_ID,
        strict_min_version: "128.0",
        data_collection_permissions: {
          required: ["none"],
        },
      },
    },
  };
}

export function buildChromiumManifest(): Record<string, unknown> {
  return {
    manifest_version: 3,
    name: EXTENSION_NAME,
    version: EXTENSION_VERSION,
    description:
      "General-purpose NixOS local integration bridge (active tab inspection, Defuddle extraction, read access, diagnostics, and declarative desktop actions).",
    key: CHROMIUM_MANIFEST_KEY,
    icons: COMMON_ICONS,
    action: COMMON_ACTION,
    permissions: COMMON_PERMISSIONS,
    host_permissions: COMMON_HOST_PERMISSIONS,
    content_scripts: COMMON_CONTENT_SCRIPTS,
    background: {
      service_worker: "background.js",
      type: "module",
    },
  };
}

export function buildFirefoxNativeHostManifest(hostBinaryPath: string): Record<string, unknown> {
  return {
    name: NATIVE_HOST_NAME,
    description: `${EXTENSION_NAME} Native Messaging Bridge`,
    path: hostBinaryPath,
    type: "stdio",
    allowed_extensions: [FIREFOX_ADDON_ID],
  };
}

export function buildChromiumNativeHostManifest(hostBinaryPath: string): Record<string, unknown> {
  return {
    name: NATIVE_HOST_NAME,
    description: `${EXTENSION_NAME} Native Messaging Bridge`,
    path: hostBinaryPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${CHROMIUM_EXTENSION_ID}/`],
  };
}
