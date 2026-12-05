import { type ActionDescriptor, type ActionRunResult, isHttpUrl } from "../../shared/protocol";
import { ext } from "../compat";
import { type FeatureContext, type FeatureModule, RpcErrorWithCode } from "../router";
import { getActiveTab } from "./core";
import { extractActiveTabArticle, extractUrlInBackgroundTab } from "./extract";

const CONTEXT_MENU_PREFIX = "nixos-action:";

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
    const actions = await listHostActions(ctx);
    const match = actions.find((a) => a.id === actionId);
    if (!match) {
      throw new RpcErrorWithCode("ACTION_NOT_FOUND", `Unknown action: ${actionId}`);
    }
    effectiveInput = match.input;
  }

  let payload: unknown = null;
  if (effectiveInput === "active-tab") {
    payload = await getActiveTab(ctx.getMeta().browser);
  } else if (effectiveInput === "extracted-article") {
    payload = await extractActiveTabArticle(ctx.getMeta().browser);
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

  let action = cachedActions.get(actionId);
  if (!action) {
    const actions = await listHostActions(ctx);
    action = actions.find((a) => a.id === actionId);
  }
  if (!action) {
    throw new RpcErrorWithCode("ACTION_NOT_FOUND", `Unknown action: ${actionId}`);
  }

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

  for (const action of actions) {
    const contexts = action.contexts?.filter((c) => c === "link" || c === "page");
    if (!contexts || contexts.length === 0) continue;

    const createProps: chrome.contextMenus.CreateProperties = {
      id: `${CONTEXT_MENU_PREFIX}${action.id}`,
      title: action.contextLabel || action.label,
      contexts: contexts as [chrome.contextMenus.ContextType, ...chrome.contextMenus.ContextType[]],
    };
    if (contexts.includes("link")) {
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
