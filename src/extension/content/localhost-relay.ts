import { DIAGNOSTICS_CHANNEL_TAG } from "../../shared/constants";

interface HookPayload {
  channel?: unknown;
  kind?: unknown;
  level?: unknown;
  message?: unknown;
  source?: unknown;
  timestamp?: unknown;
}

function getRuntime(): typeof chrome.runtime | null {
  const g = globalThis as unknown as {
    browser?: { runtime?: typeof chrome.runtime };
    chrome?: { runtime?: typeof chrome.runtime };
  };
  return g.browser?.runtime ?? g.chrome?.runtime ?? null;
}

function installLocalhostRelay(): void {
  const g = globalThis as unknown as { __nixosDiagRelayed?: boolean };
  if (g.__nixosDiagRelayed) return;
  g.__nixosDiagRelayed = true;

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window) return;
    const data = event.data as HookPayload | null;
    if (!data || typeof data !== "object") return;
    if (data.channel !== DIAGNOSTICS_CHANNEL_TAG) return;
    if (data.kind !== "console") return;

    const level = data.level === "warn" ? "warn" : "error";
    const message = typeof data.message === "string" ? data.message : "";
    if (!message) return;

    const runtime = getRuntime();
    if (!runtime?.sendMessage) return;

    try {
      const maybePromise = runtime.sendMessage({
        kind: "diag.console",
        entry: {
          level,
          message,
          source: typeof data.source === "string" ? data.source : undefined,
          timestamp: typeof data.timestamp === "number" ? data.timestamp : Date.now(),
          pageUrl: window.location.href,
        },
      }) as unknown as Promise<unknown> | undefined;
      if (maybePromise && typeof maybePromise.catch === "function") {
        void maybePromise.catch(() => {
          // Background worker may be restarting; drop silently.
        });
      }
    } catch {
      // Extension context invalidated after reload; ignore.
    }
  });
}

installLocalhostRelay();
