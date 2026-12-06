import { existsSync, readFileSync } from "node:fs";
import { resolvePrivacyConfigPath } from "../shared/paths";
import type { PrivacyConfig } from "../shared/privacy";

interface RawPrivacyFile {
  blockedDomains?: unknown;
  blockedPatterns?: unknown;
  redactParams?: unknown;
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return out.length > 0 ? out : undefined;
}

export function loadPrivacyConfig(
  configPath: string = resolvePrivacyConfigPath(),
): PrivacyConfig {
  if (!existsSync(configPath)) return {};

  let parsed: RawPrivacyFile;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as RawPrivacyFile;
  } catch {
    return {};
  }

  if (!parsed || typeof parsed !== "object") return {};

  const blockedDomains = toStringArray(parsed.blockedDomains);
  const blockedPatterns = toStringArray(parsed.blockedPatterns);
  const redactParams = toStringArray(parsed.redactParams);

  return {
    ...(blockedDomains ? { blockedDomains } : {}),
    ...(blockedPatterns ? { blockedPatterns } : {}),
    ...(redactParams ? { redactParams } : {}),
  };
}
