import os from "node:os";
import path from "node:path";
import {
  ACTIONS_CONFIG_RELPATH,
  BRIDGE_DIR_NAME,
  PRIVACY_CONFIG_RELPATH,
} from "./constants";

export function resolveBridgeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NIXOS_BROWSER_BRIDGE_DIR?.trim();
  if (override) return override;
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntime) return path.join(xdgRuntime, BRIDGE_DIR_NAME);
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return path.join(os.tmpdir(), `${BRIDGE_DIR_NAME}-${uid}`);
}

export function resolveActionsConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NIXOS_BROWSER_ACTIONS_CONFIG?.trim();
  if (override) return override;
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, ACTIONS_CONFIG_RELPATH);
}

export function resolvePrivacyConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NIXOS_BROWSER_PRIVACY_CONFIG?.trim();
  if (override) return override;
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, PRIVACY_CONFIG_RELPATH);
}
