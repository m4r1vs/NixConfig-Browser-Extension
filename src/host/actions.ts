import { existsSync, readFileSync } from "node:fs";
import { resolveActionsConfigPath } from "../shared/paths";
import type { ActionDescriptor, ActionInputKind, ActionRunResult } from "../shared/protocol";

export interface ConfiguredAction extends ActionDescriptor {
  command: string[];
}

interface RawActionsFile {
  actions?: Record<
    string,
    {
      label?: unknown;
      description?: unknown;
      command?: unknown;
      input?: unknown;
    }
  >;
}

const VALID_INPUTS = new Set<ActionInputKind>(["none", "active-tab", "extracted-article"]);

export function loadConfiguredActions(
  configPath: string = resolveActionsConfigPath(),
): Map<string, ConfiguredAction> {
  const result = new Map<string, ConfiguredAction>();
  if (!existsSync(configPath)) return result;

  let parsed: RawActionsFile;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as RawActionsFile;
  } catch {
    return result;
  }

  if (!parsed || typeof parsed !== "object" || !parsed.actions || typeof parsed.actions !== "object") {
    return result;
  }

  for (const [id, entry] of Object.entries(parsed.actions)) {
    if (!entry || typeof entry !== "object") continue;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const description = typeof entry.description === "string" ? entry.description.trim() : "";
    const rawInput = typeof entry.input === "string" ? (entry.input as ActionInputKind) : "none";
    const input: ActionInputKind = VALID_INPUTS.has(rawInput) ? rawInput : "none";
    const command = Array.isArray(entry.command)
      ? entry.command.filter((c): c is string => typeof c === "string" && c.length > 0)
      : [];

    if (!id || !label || command.length === 0) continue;
    result.set(id, { id, label, description, input, command });
  }

  return result;
}

export function listActionDescriptors(configPath?: string): ActionDescriptor[] {
  return Array.from(loadConfiguredActions(configPath).values()).map(
    ({ id, label, description, input }) => ({
      id,
      label,
      description,
      input,
    }),
  );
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
