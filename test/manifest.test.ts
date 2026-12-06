import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CHROMIUM_EXTENSION_ID,
  CHROMIUM_MANIFEST_KEY,
  EXTENSION_VERSION,
  FIREFOX_ADDON_ID,
  LOOPBACK_CONTENT_MATCHES,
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
  test("Version is 0.3.2", () => {
    expect(EXTENSION_VERSION).toBe("0.3.2");
  });

  test("Chromium pinned key hashes to exact CHROMIUM_EXTENSION_ID", () => {
    expect(deriveChromiumExtensionId(CHROMIUM_MANIFEST_KEY)).toBe(CHROMIUM_EXTENSION_ID);
  });

  test("Firefox manifest includes gecko ID, min version 128.0, container permissions, zenTabs experiment_apis, loopback content scripts, and no commands", () => {
    const manifest = buildFirefoxManifest();
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe("0.3.2");
    expect(manifest.commands).toBeUndefined();
    expect(manifest.key).toBeUndefined();

    const experiments = manifest.experiment_apis as {
      zenTabs: {
        schema: string;
        parent: { scopes: string[]; script: string; paths: string[][] };
      };
    };
    expect(experiments.zenTabs).toEqual({
      schema: "experiment/zen-tabs-schema.json",
      parent: {
        scopes: ["addon_parent"],
        script: "experiment/zen-tabs-api.js",
        paths: [["zenTabs"]],
      },
    });

    const gecko = (
      manifest.browser_specific_settings as {
        gecko: { id: string; strict_min_version: string };
      }
    ).gecko;
    expect(gecko.id).toBe(FIREFOX_ADDON_ID);
    expect(gecko.strict_min_version).toBe("128.0");

    expect((manifest.background as { scripts: string[] }).scripts).toEqual(["background.js"]);

    const perms = manifest.permissions as string[];
    expect(perms).toContain("contextMenus");
    expect(perms).toContain("history");
    expect(perms).toContain("webRequest");
    expect(perms).toContain("contextualIdentities");
    expect(perms).toContain("cookies");

    const hostPerms = manifest.host_permissions as string[];
    expect(hostPerms).toContain("<all_urls>");

    const scripts = manifest.content_scripts as Array<{
      matches: string[];
      js: string[];
      run_at: string;
      world: string;
    }>;
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toEqual({
      matches: [...LOOPBACK_CONTENT_MATCHES],
      js: ["content/localhost-hook.js"],
      run_at: "document_start",
      world: "MAIN",
    });
    expect(scripts[1]).toEqual({
      matches: [...LOOPBACK_CONTENT_MATCHES],
      js: ["content/localhost-relay.js"],
      run_at: "document_start",
      world: "ISOLATED",
    });
  });

  test("Chromium manifest includes pinned key, service_worker, <all_urls>, loopback content scripts, no Firefox-only permissions, no experiment_apis, and no commands", () => {
    const manifest = buildChromiumManifest();
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe("0.3.2");
    expect(manifest.key).toBe(CHROMIUM_MANIFEST_KEY);
    expect(manifest.commands).toBeUndefined();
    expect(manifest.experiment_apis).toBeUndefined();
    expect((manifest.background as { service_worker: string }).service_worker).toBe(
      "background.js",
    );

    const perms = manifest.permissions as string[];
    expect(perms).toContain("history");
    expect(perms).toContain("webRequest");
    expect(perms).not.toContain("contextualIdentities");
    expect(perms).not.toContain("cookies");

    const hostPerms = manifest.host_permissions as string[];
    expect(hostPerms).toContain("<all_urls>");

    const scripts = manifest.content_scripts as Array<{
      matches: string[];
      js: string[];
      run_at: string;
      world: string;
    }>;
    expect(scripts).toHaveLength(2);
    expect(scripts[0]?.world).toBe("MAIN");
    expect(scripts[1]?.world).toBe("ISOLATED");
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
