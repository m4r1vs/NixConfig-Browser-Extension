import type { ActionDescriptor, ActionRunResult } from "../../shared/protocol";
import { type FeatureContext, type FeatureModule, RpcErrorWithCode } from "../router";
import { getActiveTab } from "./core";
import { extractActiveTabArticle } from "./extract";

export async function listHostActions(ctx: FeatureContext): Promise<ActionDescriptor[]> {
  const res = (await ctx.callHost("actions.list")) as { actions?: ActionDescriptor[] };
  return Array.isArray(res?.actions) ? res.actions : [];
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
      return invokeHostAction(ctx, actionId);
    },
  },
};
