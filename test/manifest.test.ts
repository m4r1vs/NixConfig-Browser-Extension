import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CHROMIUM_EXTENSION_ID,
  CHROMIUM_MANIFEST_KEY,
  FIREFOX_ADDON_ID,
  NATIVE_HOST_NAME,
} from "../src/shared/constants";
import {
  buildChromiumManifest,
  buildChromiumNativeHostManifest,
  buildFirefoxManifest,
  buildFirefoxNativeHostManifest,
} from "../src/extension/manifest";

function deriveChromiumExtensionId(base64SpkiKey: string): string {
  const der = Buffer.from(base64SpkiKey, "base64");
  const digest = createHash("sha256").update(der).digest().subarray(0, 16);
  let out = "";
  for (const byte of digest) {
    out += String.fromCharCode(97 + (byte >> 4));
    out += String.fromCharCode(97 + (byte & 0x0f));
  }
  return out;
}

describe("Extension & Native Messaging manifests", () => {
  test("Chromium pinned key hashes to exact CHROMIUM_EXTENSION_ID", () => {
    expect(deriveChromiumExtensionId(CHROMIUM_MANIFEST_KEY)).toBe(CHROMIUM_EXTENSION_ID);
  });

  test("Firefox manifest includes gecko ID and scripts background", () => {
    const manifest = buildFirefoxManifest();
    expect(manifest.manifest_version).toBe(3);
    expect(
      (manifest.browser_specific_settings as { gecko: { id: string } }).gecko.id,
    ).toBe(FIREFOX_ADDON_ID);
    expect((manifest.background as { scripts: string[] }).scripts).toEqual(["background.js"]);
    expect(manifest.permissions as string[]).toContain("contextMenus");
    expect(manifest.key).toBeUndefined();
  });

  test("Chromium manifest includes pinned key and service_worker background", () => {
    const manifest = buildChromiumManifest();
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.key).toBe(CHROMIUM_MANIFEST_KEY);
    expect((manifest.background as { service_worker: string }).service_worker).toBe(
      "background.js",
    );
  });

  test("Native host manifests reference matching extension IDs", () => {
    const ff = buildFirefoxNativeHostManifest("/nix/store/fake/bin/nixos-browser-host");
    expect(ff.name).toBe(NATIVE_HOST_NAME);
    expect(ff.allowed_extensions).toEqual([FIREFOX_ADDON_ID]);

    const cr = buildChromiumNativeHostManifest("/nix/store/fake/bin/nixos-browser-host");
    expect(cr.name).toBe(NATIVE_HOST_NAME);
    expect(cr.allowed_origins).toEqual([`chrome-extension://${CHROMIUM_EXTENSION_ID}/`]);
  });
});
