import { isBlockedUrl, sanitizeAmbientUrl } from "../../shared/privacy";
import { type HistoryEntry, type HistoryVisit, isHttpUrl } from "../../shared/protocol";
import { ext } from "../compat";
import { type FeatureModule, RpcErrorWithCode } from "../router";
import { getPrivacyConfig } from "./core";

export const historyFeature: FeatureModule = {
  name: "history",
  methods: {
    "history.search": async (params, ctx) => {
      if (!ext.history?.search) {
        throw new RpcErrorWithCode("UNSUPPORTED", "Browser history API is unavailable.");
      }
      const browser = ctx.getMeta().browser;
      const cfg = getPrivacyConfig();
      const text = typeof params.text === "string" ? params.text : "";
      const maxResults =
        typeof params.maxResults === "number" && params.maxResults > 0
          ? Math.min(500, Math.floor(params.maxResults))
          : 50;

      const query: chrome.history.HistoryQuery = {
        text,
        maxResults,
        ...(typeof params.startTime === "number" ? { startTime: params.startTime } : {}),
        ...(typeof params.endTime === "number" ? { endTime: params.endTime } : {}),
      };

      const items = await ext.history.search(query);
      const entries: HistoryEntry[] = [];

      for (const item of items) {
        const rawUrl = (item.url || "").trim();
        if (!rawUrl || !isHttpUrl(rawUrl) || isBlockedUrl(rawUrl, cfg)) {
          continue;
        }
        entries.push({
          url: sanitizeAmbientUrl(rawUrl, cfg),
          title: (item.title || "").trim(),
          lastVisitTime: typeof item.lastVisitTime === "number" ? item.lastVisitTime : 0,
          visitCount: typeof item.visitCount === "number" ? item.visitCount : 0,
          browser,
        });
      }

      return { entries };
    },

    "history.visits": async (params) => {
      if (!ext.history?.getVisits) {
        throw new RpcErrorWithCode("UNSUPPORTED", "Browser history API is unavailable.");
      }
      const url = typeof params.url === "string" ? params.url.trim() : "";
      if (!isHttpUrl(url)) {
        throw new RpcErrorWithCode("INVALID_PARAMS", `Invalid HTTP(S) URL: ${url}`);
      }
      if (isBlockedUrl(url, getPrivacyConfig())) {
        throw new RpcErrorWithCode("BLOCKED_URL", "This URL is blocked by the privacy policy.");
      }

      const rawVisits = await ext.history.getVisits({ url });
      const visits: HistoryVisit[] = rawVisits.map((v) => ({
        visitTime: typeof v.visitTime === "number" ? v.visitTime : 0,
        transition: typeof v.transition === "string" ? v.transition : "",
      }));

      return { url, visits };
    },
  },
};
