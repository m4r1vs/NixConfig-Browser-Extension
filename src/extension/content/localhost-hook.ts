import { DIAGNOSTICS_CHANNEL_TAG } from "../../shared/constants";

const MAX_ARG_LEN = 1200;
const MAX_MESSAGE_LEN = 4000;

function truncate(str: string, max: number): string {
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

function serializeValue(value: unknown, depth: number, seen: WeakSet<object>): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const t = typeof value;
  if (t === "string") return truncate(value as string, MAX_ARG_LEN);
  if (t === "number" || t === "boolean" || t === "bigint") return String(value);
  if (t === "symbol") return String(value);
  if (t === "function") return `[Function ${(value as { name?: string }).name || "anonymous"}]`;

  if (value instanceof Error) {
    const header = `${value.name || "Error"}: ${value.message || ""}`.trim();
    const stack = typeof value.stack === "string" ? value.stack : "";
    if (stack && stack.includes(value.message || "")) {
      return truncate(stack, MAX_ARG_LEN);
    }
    return truncate(stack ? `${header}\n${stack}` : header, MAX_ARG_LEN);
  }

  if (typeof Node !== "undefined" && value instanceof Node) {
    if (value instanceof Element) {
      const tag = value.tagName.toLowerCase();
      const id = value.id ? `#${value.id}` : "";
      const cls =
        typeof value.className === "string" && value.className.trim()
          ? `.${value.className.trim().split(/\s+/).slice(0, 2).join(".")}`
          : "";
      return `<${tag}${id}${cls}>`;
    }
    return `[Node ${value.nodeName}]`;
  }

  if (typeof value === "object") {
    const obj = value as object;
    if (seen.has(obj)) return "[Circular]";
    if (depth >= 2) return Array.isArray(obj) ? `[Array(${obj.length})]` : "[Object]";
    seen.add(obj);

    try {
      if (Array.isArray(obj)) {
        const items = obj.slice(0, 20).map((item) => serializeValue(item, depth + 1, seen));
        if (obj.length > 20) items.push(`…+${obj.length - 20}`);
        return truncate(`[${items.join(", ")}]`, MAX_ARG_LEN);
      }
      const keys = Object.keys(obj as Record<string, unknown>);
      const parts = keys.slice(0, 20).map((k) => {
        try {
          return `${k}: ${serializeValue((obj as Record<string, unknown>)[k], depth + 1, seen)}`;
        } catch {
          return `${k}: [Unreadable]`;
        }
      });
      if (keys.length > 20) parts.push(`…+${keys.length - 20}`);
      return truncate(`{${parts.join(", ")}}`, MAX_ARG_LEN);
    } catch {
      return "[Object]";
    } finally {
      seen.delete(obj);
    }
  }

  return String(value);
}

function safeFormatArgs(args: unknown[]): string {
  const parts: string[] = [];
  for (const arg of args) {
    try {
      parts.push(serializeValue(arg, 0, new WeakSet()));
    } catch {
      parts.push("[Unserializable]");
    }
  }
  return truncate(parts.join(" "), MAX_MESSAGE_LEN);
}

function postDiagnostic(level: "error" | "warn", message: string, source?: string): void {
  try {
    window.postMessage(
      {
        channel: DIAGNOSTICS_CHANNEL_TAG,
        kind: "console",
        level,
        message: truncate(message, MAX_MESSAGE_LEN),
        ...(source ? { source: truncate(source, 500) } : {}),
        timestamp: Date.now(),
      },
      "*",
    );
  } catch {
    // Never break page code if postMessage fails.
  }
}

function installLocalhostDiagnosticsHook(): void {
  const g = window as unknown as { __nixosDiagHooked?: boolean };
  if (g.__nixosDiagHooked) return;
  g.__nixosDiagHooked = true;

  try {
    const origError = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      try {
        postDiagnostic("error", safeFormatArgs(args));
      } catch {
        // Ignore hook errors.
      }
      origError(...args);
    };

    const origWarn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
      try {
        postDiagnostic("warn", safeFormatArgs(args));
      } catch {
        // Ignore hook errors.
      }
      origWarn(...args);
    };
  } catch {
    // Console may be frozen on strict pages.
  }

  window.addEventListener("error", (event: ErrorEvent) => {
    try {
      const source = event.filename
        ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}`
        : undefined;
      const message =
        event.error !== undefined && event.error !== null
          ? safeFormatArgs([event.error])
          : event.message || "Uncaught error";
      postDiagnostic("error", message, source);
    } catch {
      // Ignore listener errors.
    }
  });

  window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    try {
      const reason = safeFormatArgs([event.reason]);
      postDiagnostic("error", `Unhandled rejection: ${reason}`);
    } catch {
      // Ignore listener errors.
    }
  });
}

installLocalhostDiagnosticsHook();
