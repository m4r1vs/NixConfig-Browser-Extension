import {
  CHROMIUM_EXTENSION_ID,
  CHROMIUM_MANIFEST_KEY,
  EXTENSION_NAME,
  EXTENSION_VERSION,
  FIREFOX_ADDON_ID,
  NATIVE_HOST_NAME,
} from "../shared/constants";

const COMMON_PERMISSIONS = ["tabs", "scripting", "nativeMessaging", "alarms", "contextMenus"];
const COMMON_HOST_PERMISSIONS = ["http://*/*", "https://*/*"];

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

const COMMON_COMMANDS = {
  "run-primary-action": {
    suggested_key: {
      default: "Alt+Shift+R",
    },
    description: "Run primary NixOS Integration action on the current tab",
  },
};

export function buildFirefoxManifest(): Record<string, unknown> {
  return {
    manifest_version: 3,
    name: EXTENSION_NAME,
    version: EXTENSION_VERSION,
    description:
      "General-purpose NixOS local integration bridge (active tab inspection, Defuddle extraction, and declarative desktop actions).",
    icons: COMMON_ICONS,
    action: COMMON_ACTION,
    commands: COMMON_COMMANDS,
    permissions: COMMON_PERMISSIONS,
    host_permissions: COMMON_HOST_PERMISSIONS,
    background: {
      scripts: ["background.js"],
      type: "module",
    },
    browser_specific_settings: {
      gecko: {
        id: FIREFOX_ADDON_ID,
        strict_min_version: "121.0",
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
      "General-purpose NixOS local integration bridge (active tab inspection, Defuddle extraction, and declarative desktop actions).",
    key: CHROMIUM_MANIFEST_KEY,
    icons: COMMON_ICONS,
    action: COMMON_ACTION,
    commands: COMMON_COMMANDS,
    permissions: COMMON_PERMISSIONS,
    host_permissions: COMMON_HOST_PERMISSIONS,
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
