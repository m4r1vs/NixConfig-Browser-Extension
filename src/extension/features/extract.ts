import {
  DEFAULT_EXTRACT_URL_SETTLE_MS,
  DEFAULT_EXTRACT_URL_TIMEOUT_MS,
} from "../../shared/constants";
import { type ExtractedArticle, isHttpUrl } from "../../shared/protocol";
import { ext } from "../compat";
import { type FeatureModule, RpcErrorWithCode } from "../router";
import { getActiveTab } from "./core";

interface RawContentExtraction {
  ok: boolean;
  error?: string;
  article?: Omit<ExtractedArticle, "browser">;
}

async function runExtractionInTab(
  tabId: number,
  browser: ExtractedArticle["browser"],
): Promise<ExtractedArticle> {
  await ext.scripting.executeScript({
    target: { tabId },
    files: ["content/extract.js"],
  });

  const results = await ext.scripting.executeScript({
    target: { tabId },
    func: () => {
      const fn = (
        globalThis as unknown as {
          __nixosIntegrationExtract?: () => Promise<unknown>;
        }
      ).__nixosIntegrationExtract;
      if (typeof fn !== "function") {
        return { ok: false, error: "Extractor function was not registered in tab." };
      }
      return fn();
    },
  });

  const payload = results?.[0]?.result as RawContentExtraction | undefined;
  if (!payload) {
    throw new RpcErrorWithCode(
      "EXTRACTION_FAILED",
      "Content script returned no result (page may restrict script injection).",
    );
  }
  if (!payload.ok || !payload.article) {
    throw new RpcErrorWithCode(
      "EXTRACTION_FAILED",
      payload.error || "Defuddle failed to extract article content from tab.",
    );
  }

  return {
    ...payload.article,
    browser,
  };
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      ext.tabs.onUpdated.removeListener(onUpdated);
      ext.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
    };

    const onUpdated = (id: number, changeInfo: { status?: string }) => {
      if (id !== tabId) return;
      if (changeInfo.status === "complete") {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onRemoved = (id: number) => {
      if (id !== tabId || settled) return;
      settled = true;
      cleanup();
      reject(new RpcErrorWithCode("TAB_CLOSED", "Background extraction tab was closed before loading."));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new RpcErrorWithCode("TIMEOUT", `Timed out waiting ${timeoutMs}ms for URL to load.`));
    }, timeoutMs);

    ext.tabs.onUpdated.addListener(onUpdated);
    ext.tabs.onRemoved.addListener(onRemoved);

    // Handle the rare case where the tab already completed before listeners attached.
    ext.tabs
      .get(tabId)
      .then((tab) => {
        if (!settled && tab.status === "complete" && isHttpUrl(tab.url)) {
          settled = true;
          cleanup();
          resolve();
        }
      })
      .catch(() => {
        // Ignore transient lookup errors; onRemoved/timer will handle failure.
      });
  });
}

export async function extractActiveTabArticle(
  browser: ExtractedArticle["browser"],
): Promise<ExtractedArticle> {
  const tab = await getActiveTab(browser);
  if (!tab) {
    throw new RpcErrorWithCode("NO_ACTIVE_TAB", "No active browser tab found.");
  }
  if (!tab.isHttp) {
    throw new RpcErrorWithCode(
      "NON_HTTP_TAB",
      `Active tab is not an HTTP(S) page: ${tab.url || "(empty)"}`,
    );
  }
  return runExtractionInTab(tab.id, browser);
}

export const extractFeature: FeatureModule = {
  name: "extract",
  methods: {
    "page.extractActive": async (_params, ctx) => {
      const article = await extractActiveTabArticle(ctx.getMeta().browser);
      return { article };
    },

    "page.extractTab": async (params, ctx) => {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId) || tabId < 0) {
        throw new RpcErrorWithCode("INVALID_PARAMS", "tabId must be a non-negative integer.");
      }
      const tab = await ext.tabs.get(tabId);
      if (!isHttpUrl(tab.url)) {
        throw new RpcErrorWithCode(
          "NON_HTTP_TAB",
          `Tab ${tabId} is not an HTTP(S) page: ${tab.url || "(empty)"}`,
        );
      }
      const article = await runExtractionInTab(tabId, ctx.getMeta().browser);
      return { article };
    },

    "page.extractUrl": async (params, ctx) => {
      const url = typeof params.url === "string" ? params.url.trim() : "";
      if (!isHttpUrl(url)) {
        throw new RpcErrorWithCode("INVALID_PARAMS", `Invalid HTTP(S) URL: ${url}`);
      }
      const timeoutMs =
        typeof params.timeoutMs === "number" && params.timeoutMs >= 2000
          ? params.timeoutMs
          : DEFAULT_EXTRACT_URL_TIMEOUT_MS;
      const settleMs =
        typeof params.settleMs === "number" && params.settleMs >= 0
          ? params.settleMs
          : DEFAULT_EXTRACT_URL_SETTLE_MS;

      const created = await ext.tabs.create({ url, active: false });
      const tabId = created.id;
      if (typeof tabId !== "number") {
        throw new RpcErrorWithCode("TAB_CREATE_FAILED", "Browser failed to create background tab.");
      }

      try {
        await waitForTabComplete(tabId, timeoutMs);
        if (settleMs > 0) {
          await new Promise((r) => setTimeout(r, settleMs));
        }
        const article = await runExtractionInTab(tabId, ctx.getMeta().browser);
        return { article };
      } finally {
        try {
          await ext.tabs.remove(tabId);
        } catch {
          // Tab may already have been closed by the user.
        }
      }
    },
  },
};
