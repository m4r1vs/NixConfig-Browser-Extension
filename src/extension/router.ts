import type { BrowserMeta, RpcRequest, RpcResponse } from "../shared/protocol";

export interface FeatureContext {
  getMeta: () => BrowserMeta;
  callHost: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
}

export type RpcHandler = (
  params: Record<string, unknown>,
  ctx: FeatureContext,
) => Promise<unknown> | unknown;

export interface FeatureModule {
  name: string;
  methods: Record<string, RpcHandler>;
}

export class RpcErrorWithCode extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class RpcRouter {
  private readonly handlers = new Map<string, RpcHandler>();
  private readonly featureNames: string[] = [];

  register(feature: FeatureModule): void {
    this.featureNames.push(feature.name);
    for (const [method, handler] of Object.entries(feature.methods)) {
      if (this.handlers.has(method)) {
        throw new Error(`Duplicate RPC method registered: ${method}`);
      }
      this.handlers.set(method, handler);
    }
  }

  listFeatures(): string[] {
    return [...this.featureNames];
  }

  listMethods(): string[] {
    return [...this.handlers.keys()];
  }

  async dispatch(req: RpcRequest, ctx: FeatureContext): Promise<RpcResponse> {
    const handler = this.handlers.get(req.method);
    if (!handler) {
      return {
        type: "response",
        id: req.id,
        ok: false,
        error: {
          code: "METHOD_NOT_FOUND",
          message: `Unknown RPC method: ${req.method}`,
        },
      };
    }

    try {
      const result = await handler(req.params ?? {}, ctx);
      return {
        type: "response",
        id: req.id,
        ok: true,
        result,
      };
    } catch (err) {
      if (err instanceof RpcErrorWithCode) {
        return {
          type: "response",
          id: req.id,
          ok: false,
          error: {
            code: err.code,
            message: err.message,
          },
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        type: "response",
        id: req.id,
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message,
        },
      };
    }
  }
}
