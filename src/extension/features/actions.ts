import { isBlockedUrl, isInspectableTab } from "../../shared/privacy";
import {
  type ActionContextKind,
  type ActionDescriptor,
  type ActionRunResult,
  type PageContextPayload,
  isHttpUrl,
} from "../../shared/protocol";
import { ext } from "../compat";
import { type FeatureContext, type FeatureModule, RpcErrorWithCode } from "../router";
import { getActiveTab, getPrivacyConfig, normalizeTab } from "./core";
import { extractActiveTabArticle, extractUrlInBackgroundTab } from "./extract";
import { readTabInternal } from "./read";

const CONTEXT_MENU_PREFIX = "nixos-action:";
const PAGE_CONTEXT_MAX_CHARS = 32_000;

const cachedActions = new Map<string, ActionDescriptor>();

export async function listHostActions(ctx: FeatureContext): Promise<ActionDescriptor[]> {
  const res = (await ctx.callHost("actions.list")) as { actions?: ActionDescriptor[] };
  const actions = Array.isArray(res?.actions) ? res.actions : [];
  cachedActions.clear();
  for (const action of actions) {
    cachedActions.set(action.id, action);
  }
  return actions;
}

async function resolveActionDescriptor(
  ctx: FeatureContext,
  actionId: string,
): Promise<ActionDescriptor> {
  let action = cachedActions.get(actionId);
  if (!action) {
    const actions = await listHostActions(ctx);
    action = actions.find((a) => a.id === actionId);
  }
  if (!action) {
    throw new RpcErrorWithCode("ACTION_NOT_FOUND", `Unknown action: ${actionId}`);
  }
  return action;
}

async function sendHostNotification(
  ctx: FeatureContext,
  summary: string,
  body: string,
  options: {
    urgency?: "low" | "normal" | "critical";
    timeoutMs?: number;
    syncTag?: string;
    transient?: boolean;
  } = {},
): Promise<void> {
  try {
    await ctx.callHost("host.notify", { summary, body, ...options }, 5000);
  } catch {
    // Notifications are best-effort; never fail an action if notify is unconfigured.
  }
}

export async function invokeHostAction(
  ctx: FeatureContext,
  actionId: string,
  inputKind?: ActionDescriptor["input"],
): Promise<ActionRunResult> {
  let effectiveInput = inputKind;
  if (!effectiveInput) {
    const match = await resolveActionDescriptor(ctx, actionId);
    effectiveInput = match.input;
  }

  const browser = ctx.getMeta().browser;
  let payload: unknown = null;
  if (effectiveInput === "active-tab") {
    payload = await getActiveTab(browser);
  } else if (effectiveInput === "extracted-article") {
    payload = await extractActiveTabArticle(browser);
  } else if (effectiveInput === "page-context") {
    const active = await getActiveTab(browser);
    if (!active) {
      throw new RpcErrorWithCode("NO_ACTIVE_TAB", "No active inspectable browser tab found.");
    }
    const page = await readTabInternal(active.id, browser, {
      mode: "auto",
      maxChars: PAGE_CONTEXT_MAX_CHARS,
    });
    const ctxPayload: PageContextPayload = {
      contextKind: "page",
      browser,
      tabId: active.id,
      windowId: active.windowId,
      url: page.url,
      title: page.title,
      ...(active.containerName ? { containerName: active.containerName } : {}),
      markdown: page.markdown,
      text: page.text,
    };
    payload = ctxPayload;
  }

  const res = (await ctx.callHost("actions.run", { actionId, payload }, 120_000)) as ActionRunResult;
  return res;
}

export async function invokeHostActionOnLink(
  ctx: FeatureContext,
  actionId: string,
  linkUrl: string,
  options: { cookieStoreId?: string; windowId?: number } = {},
): Promise<ActionRunResult> {
  if (!isHttpUrl(linkUrl)) {
    throw new RpcErrorWithCode("INVALID_PARAMS", `Not an HTTP(S) link: ${linkUrl}`);
  }

  const action = await resolveActionDescriptor(ctx, actionId);

  let domain = linkUrl;
  try {
    domain = new URL(linkUrl).hostname.replace(/^www\./, "");
  } catch {
    // Keep raw URL fallback.
  }

  const title = action.contextLabel || action.label;
  await sendHostNotification(ctx, title, `Loading & extracting link from ${domain}...`, {
    urgency: "low",
    timeoutMs: 30_000,
    syncTag: action.notifyTag,
    transient: true,
  });

  let payload: unknown = null;
  try {
    if (action.input === "extracted-article") {
      payload = await extractUrlInBackgroundTab(ctx.getMeta().browser, linkUrl, {
        cookieStoreId: options.cookieStoreId,
        windowId: options.windowId,
      });
    } else if (action.input === "active-tab") {
      payload = {
        id: -1,
        windowId: options.windowId ?? -1,
        url: linkUrl,
        title: domain,
        active: false,
        pinned: false,
        incognito: false,
        isHttp: true,
        discarded: false,
        audible: false,
        muted: false,
        browser: ctx.getMeta().browser,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await sendHostNotification(ctx, `${title} Failed`, message, {
      urgency: "critical",
      timeoutMs: 9000,
      syncTag: action.notifyTag,
    });
    throw err;
  }

  const res = (await ctx.callHost("actions.run", { actionId, payload }, 120_000)) as ActionRunResult;
  return res;
}

export async function invokeHostActionFromMenu(
  ctx: FeatureContext,
  actionId: string,
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
): Promise<ActionRunResult> {
  const action = await resolveActionDescriptor(ctx, actionId);
  const browser = ctx.getMeta().browser;

  // Preserve reMarkable's existing link-extraction + progress toast behavior intact.
  if (action.input === "extracted-article") {
    if (info.linkUrl) {
      const cookieStoreId = (tab as (chrome.tabs.Tab & { cookieStoreId?: string }) | undefined)
        ?.cookieStoreId;
      return invokeHostActionOnLink(ctx, actionId, info.linkUrl, {
        cookieStoreId,
        windowId: tab?.windowId,
      });
    }
    return invokeHostAction(ctx, actionId, "extracted-article");
  }

  // Unified page-context flow: inspects the clicked tab directly (works even on inactive
  // Zen Split View panes) and sends immediately without slow link pre-fetching or fake toasts.
  if (action.input === "page-context") {
    const cfg = getPrivacyConfig();
    if (!tab || typeof tab.id !== "number") {
      throw new RpcErrorWithCode("NO_ACTIVE_TAB", "Clicked tab is unavailable.");
    }
    if (!isInspectableTab(tab, cfg)) {
      throw new RpcErrorWithCode(
        tab.incognito ? "INCOGNITO_TAB" : "BLOCKED_URL",
        "Cannot run action on incognito, non-HTTP, or blocked tab.",
      );
    }

    const tabInfo = normalizeTab(tab, browser);
    const linkUrl = typeof info.linkUrl === "string" ? info.linkUrl.trim() : "";
    const selectionText = typeof info.selectionText === "string" ? info.selectionText.trim() : "";

    let payload: PageContextPayload;

    if (linkUrl && isHttpUrl(linkUrl)) {
      if (isBlockedUrl(linkUrl, cfg)) {
        throw new RpcErrorWithCode("BLOCKED_URL", "Target link is blocked by the privacy policy.");
      }
      payload = {
        contextKind: "link",
        browser,
        tabId: tabInfo.id,
        windowId: tabInfo.windowId,
        url: tabInfo.url,
        title: tabInfo.title,
        ...(tabInfo.containerName ? { containerName: tabInfo.containerName } : {}),
        linkUrl,
      };
    } else if (selectionText) {
      let selectionContext: string | undefined;
      try {
        const readRes = await readTabInternal(tabInfo.id, browser, { mode: "selection" });
        if (readRes.selection?.context) {
          selectionContext = readRes.selection.context;
        }
      } catch {
        // Fallback to raw info.selectionText if script injection is restricted.
      }
      payload = {
        contextKind: "selection",
        browser,
        tabId: tabInfo.id,
        windowId: tabInfo.windowId,
        url: tabInfo.url,
        title: tabInfo.title,
        ...(tabInfo.containerName ? { containerName: tabInfo.containerName } : {}),
        selectionText,
        ...(selectionContext ? { selectionContext } : {}),
      };
    } else {
      let markdown = "";
      let text = "";
      let title = tabInfo.title;
      try {
        const readRes = await readTabInternal(tabInfo.id, browser, {
          mode: "auto",
          maxChars: PAGE_CONTEXT_MAX_CHARS,
        });
        markdown = readRes.markdown;
        text = readRes.text;
        if (readRes.title) title = readRes.title;
      } catch {
        // Fallback to tab metadata if page cannot be scripted (e.g., restricted page).
      }
      payload = {
        contextKind: "page",
        browser,
        tabId: tabInfo.id,
        windowId: tabInfo.windowId,
        url: tabInfo.url,
        title,
        ...(tabInfo.containerName ? { containerName: tabInfo.containerName } : {}),
        ...(markdown ? { markdown } : {}),
        ...(text ? { text } : {}),
      };
    }

    const res = (await ctx.callHost(
      "actions.run",
      { actionId, payload },
      120_000,
    )) as ActionRunResult;
    return res;
  }

  if (info.linkUrl) {
    const cookieStoreId = (tab as (chrome.tabs.Tab & { cookieStoreId?: string }) | undefined)
      ?.cookieStoreId;
    return invokeHostActionOnLink(ctx, actionId, info.linkUrl, {
      cookieStoreId,
      windowId: tab?.windowId,
    });
  }

  return invokeHostAction(ctx, actionId, action.input);
}

export async function syncContextMenus(ctx: FeatureContext): Promise<void> {
  if (!ext.contextMenus) return;
  let actions: ActionDescriptor[];
  try {
    actions = await listHostActions(ctx);
  } catch {
    return;
  }

  await new Promise<void>((resolve) => {
    try {
      const maybePromise = ext.contextMenus.removeAll(() => resolve()) as unknown as
        | Promise<void>
        | undefined;
      if (maybePromise && typeof maybePromise.then === "function") {
        void maybePromise.then(() => resolve(), () => resolve());
      }
    } catch {
      resolve();
    }
  });

  const allowedContexts = new Set<ActionContextKind>(["link", "page", "selection"]);

  for (const action of actions) {
    const contexts = action.contexts?.filter((c) => allowedContexts.has(c));
    if (!contexts || contexts.length === 0) continue;

    const createProps: chrome.contextMenus.CreateProperties = {
      id: `${CONTEXT_MENU_PREFIX}${action.id}`,
      title: action.contextLabel || action.label,
      contexts: contexts as [chrome.contextMenus.ContextType, ...chrome.contextMenus.ContextType[]],
      documentUrlPatterns: ["http://*/*", "https://*/*"],
    };
    // Only set targetUrlPatterns on link-only actions; in Firefox/Zen and Chromium,
    // targetUrlPatterns hides the menu item on non-link contexts (page / selection).
    if (contexts.every((c) => c === "link")) {
      createProps.targetUrlPatterns = ["http://*/*", "https://*/*"];
    }
    try {
      ext.contextMenus.create(createProps);
    } catch {
      // Ignore duplicate ID races if two syncs overlap.
    }
  }
}

export function parseActionMenuId(menuItemId: string | number): string | null {
  if (typeof menuItemId !== "string" || !menuItemId.startsWith(CONTEXT_MENU_PREFIX)) {
    return null;
  }
  return menuItemId.slice(CONTEXT_MENU_PREFIX.length);
}

export const actionsFeature: FeatureModule = {
  name: "actions",
  methods: {
    "actions.list": async (_params, ctx) => ({
      actions: await listHostActions(ctx),
    }),

    "actions.invoke": async (params, ctx) => {
      const actionId = typeof params.actionId === "string" ? params.actionId.trim() : "";
      if (!actionId) {
        throw new RpcErrorWithCode("INVALID_PARAMS", "actionId is required.");
      }
      const linkUrl = typeof params.linkUrl === "string" ? params.linkUrl.trim() : "";
      if (linkUrl) {
        return invokeHostActionOnLink(ctx, actionId, linkUrl);
      }
      return invokeHostAction(ctx, actionId);
    },
  },
};
