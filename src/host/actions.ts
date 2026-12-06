import { existsSync, readFileSync } from "node:fs";
import { resolveActionsConfigPath } from "../shared/paths";
import type {
  ActionContextKind,
  ActionDescriptor,
  ActionInputKind,
  ActionRunResult,
} from "../shared/protocol";

export interface ConfiguredAction extends ActionDescriptor {
  command: string[];
}

export interface ActionsConfig {
  actions: Map<string, ConfiguredAction>;
  notifyCommand: string[];
}

interface RawActionsFile {
  notifyCommand?: unknown;
  actions?: Record<
    string,
    {
      label?: unknown;
      contextLabel?: unknown;
      description?: unknown;
      command?: unknown;
      input?: unknown;
      contexts?: unknown;
      showInPopup?: unknown;
      notifyTag?: unknown;
    }
  >;
}

const VALID_INPUTS = new Set<ActionInputKind>([
  "none",
  "active-tab",
  "extracted-article",
  "page-context",
]);
const VALID_CONTEXTS = new Set<ActionContextKind>(["link", "page", "selection"]);

export function loadActionsConfig(
  configPath: string = resolveActionsConfigPath(),
): ActionsConfig {
  const actions = new Map<string, ConfiguredAction>();
  let notifyCommand: string[] = [];

  if (!existsSync(configPath)) return { actions, notifyCommand };

  let parsed: RawActionsFile;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as RawActionsFile;
  } catch {
    return { actions, notifyCommand };
  }

  if (!parsed || typeof parsed !== "object") {
    return { actions, notifyCommand };
  }

  if (Array.isArray(parsed.notifyCommand)) {
    notifyCommand = parsed.notifyCommand.filter(
      (c): c is string => typeof c === "string" && c.length > 0,
    );
  }

  if (!parsed.actions || typeof parsed.actions !== "object") {
    return { actions, notifyCommand };
  }

  for (const [id, entry] of Object.entries(parsed.actions)) {
    if (!entry || typeof entry !== "object") continue;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const contextLabel = typeof entry.contextLabel === "string" ? entry.contextLabel.trim() : "";
    const description = typeof entry.description === "string" ? entry.description.trim() : "";
    const notifyTag = typeof entry.notifyTag === "string" ? entry.notifyTag.trim() : "";
    const rawInput = typeof entry.input === "string" ? (entry.input as ActionInputKind) : "none";
    const input: ActionInputKind = VALID_INPUTS.has(rawInput) ? rawInput : "none";
    const contexts = Array.isArray(entry.contexts)
      ? entry.contexts.filter(
          (c): c is ActionContextKind =>
            typeof c === "string" && VALID_CONTEXTS.has(c as ActionContextKind),
        )
      : [];
    const showInPopup = typeof entry.showInPopup === "boolean" ? entry.showInPopup : true;
    const command = Array.isArray(entry.command)
      ? entry.command.filter((c): c is string => typeof c === "string" && c.length > 0)
      : [];

    if (!id || !label || command.length === 0) continue;
    actions.set(id, {
      id,
      label,
      description,
      input,
      showInPopup,
      ...(contextLabel ? { contextLabel } : {}),
      ...(contexts.length > 0 ? { contexts } : {}),
      ...(notifyTag ? { notifyTag } : {}),
      command,
    });
  }

  return { actions, notifyCommand };
}

export function loadConfiguredActions(
  configPath: string = resolveActionsConfigPath(),
): Map<string, ConfiguredAction> {
  return loadActionsConfig(configPath).actions;
}

export function listActionDescriptors(configPath?: string): ActionDescriptor[] {
  return Array.from(loadConfiguredActions(configPath).values()).map(
    ({ id, label, description, input, contextLabel, contexts, showInPopup, notifyTag }) => ({
      id,
      label,
      description,
      input,
      showInPopup: showInPopup !== false,
      ...(contextLabel ? { contextLabel } : {}),
      ...(contexts && contexts.length > 0 ? { contexts } : {}),
      ...(notifyTag ? { notifyTag } : {}),
    }),
  );
}

export async function runHostNotification(
  params: {
    summary: string;
    body?: string;
    urgency?: string;
    timeoutMs?: number;
    syncTag?: string;
    transient?: boolean;
  },
  configPath?: string,
): Promise<{ ok: boolean }> {
  const { notifyCommand } = loadActionsConfig(configPath);
  if (notifyCommand.length === 0) {
    return { ok: false };
  }

  const urgency =
    params.urgency === "low" || params.urgency === "critical" ? params.urgency : "normal";
  const timeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? Math.round(params.timeoutMs) : 5000;

  const argv = [...notifyCommand, "-u", urgency, "-t", String(timeoutMs)];
  if (params.transient) {
    argv.push("-e");
  }
  if (params.syncTag) {
    argv.push("-h", `string:synchronous:${params.syncTag}`);
  }
  argv.push(params.summary);
  if (params.body) {
    argv.push(params.body);
  }

  try {
    const proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const code = await proc.exited;
    return { ok: code === 0 };
  } catch {
    return { ok: false };
  }
}

export async function runConfiguredAction(
  actionId: string,
  payload: unknown,
  configPath?: string,
): Promise<ActionRunResult> {
  const actions = loadConfiguredActions(configPath);
  const action = actions.get(actionId);
  if (!action) {
    return {
      ok: false,
      actionId,
      exitCode: 127,
      message: `Action '${actionId}' is not registered in actions.json.`,
    };
  }

  const stdinText = payload !== undefined && payload !== null ? JSON.stringify(payload) : "";
  const proc = Bun.spawn(action.command, {
    stdin: new TextEncoder().encode(stdinText),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  let parsed: Record<string, unknown> | undefined;
  const trimmedOut = stdout.trim();
  if (trimmedOut.startsWith("{")) {
    try {
      const candidate = JSON.parse(trimmedOut);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }
  }

  if (exitCode === 0) {
    const title = typeof parsed?.title === "string" ? parsed.title : "";
    const remotePath = typeof parsed?.remote_path === "string" ? parsed.remote_path : "";
    const msg =
      typeof parsed?.message === "string"
        ? parsed.message
        : title && remotePath
          ? `Sent '${title}' -> ${remotePath}`
          : trimmedOut || `${action.label} succeeded.`;
    return {
      ok: true,
      actionId,
      exitCode,
      message: msg,
      data: parsed,
    };
  }

  const errMsg =
    (typeof parsed?.error === "string" && parsed.error) ||
    stderr.trim() ||
    trimmedOut ||
    `Command exited with code ${exitCode}`;

  return {
    ok: false,
    actionId,
    exitCode,
    message: errMsg,
    data: parsed,
  };
}
