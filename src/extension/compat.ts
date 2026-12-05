import { EXTENSION_VERSION } from "../shared/constants";
import type { BrowserKind, BrowserMeta } from "../shared/protocol";

// Minimal cross-browser WebExtension API surface that works identically on
// Firefox/Zen (`globalThis.browser`) and Chromium/Helium (`globalThis.chrome`).
type BrowserNamespace = typeof chrome & {
  runtime: typeof chrome.runtime & {
    getBrowserInfo?: () => Promise<{ name?: string; vendor?: string; version?: string }>;
  };
};

export function getWebExtApi(): BrowserNamespace {
  const g = globalThis as unknown as { browser?: BrowserNamespace; chrome?: BrowserNamespace };
  const api = g.browser ?? g.chrome;
  if (!api) {
    throw new Error("WebExtension API is not available in this context");
  }
  return api;
}

export const ext = getWebExtApi();

export async function detectBrowserMeta(features: string[]): Promise<BrowserMeta> {
  let browser: BrowserKind = "unknown";
  let browserName = "Browser";
  let version = "";

  if (typeof ext.runtime.getBrowserInfo === "function") {
    try {
      const info = await ext.runtime.getBrowserInfo();
      browserName = info.name || "Firefox";
      version = info.version || "";
      const lower = `${info.name ?? ""} ${info.vendor ?? ""}`.toLowerCase();
      if (lower.includes("zen")) {
        browser = "zen";
      } else if (lower.includes("firefox") || lower.includes("librewolf") || lower.includes("floorp")) {
        browser = "firefox";
      } else {
        browser = "firefox";
      }
    } catch {
      browser = "firefox";
      browserName = "Firefox";
    }
  } else {
    const ua = globalThis.navigator?.userAgent ?? "";
    const uaData = (
      globalThis.navigator as Navigator & {
        userAgentData?: { brands?: Array<{ brand: string; version: string }> };
      }
    )?.userAgentData;
    const brandNames = (uaData?.brands ?? []).map((b) => b.brand.toLowerCase()).join(" ");
    const combined = `${ua} ${brandNames}`.toLowerCase();

    if (combined.includes("helium")) {
      browser = "helium";
      browserName = "Helium";
    } else if (combined.includes("chrome") || combined.includes("chromium")) {
      // Helium presents standard Chromium UA unless branded; report helium if identifiable, else chromium.
      browser = "chromium";
      browserName = "Chromium";
    }

    const verMatch = ua.match(/(?:Chrome|Chromium|Firefox)\/([\d.]+)/i);
    if (verMatch?.[1]) {
      version = verMatch[1];
    }
  }

  return {
    browser,
    browserName,
    version,
    extensionVersion: ext.runtime.getManifest?.().version ?? EXTENSION_VERSION,
    features,
  };
}
