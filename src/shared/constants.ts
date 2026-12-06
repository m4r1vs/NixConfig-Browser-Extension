export const EXTENSION_NAME = "NixOS Integration";
export const EXTENSION_VERSION = "0.3.1";
export const NATIVE_HOST_NAME = "dev.niveri.nixos_integration";
export const FIREFOX_ADDON_ID = "nixos-integration@niveri.dev";

// Deterministic Chromium extension ID derived from SHA-256(DER(SPKI))[0..16] (a-p nibbles).
// Pinning `key` in Chromium's manifest.json keeps this ID stable across /nix/store rebuilds
// so Chromium Native Messaging `allowed_origins` never breaks.
export const CHROMIUM_EXTENSION_ID = "hmeedgggkchagbfmnfcfkolmkpllfejg";
export const CHROMIUM_MANIFEST_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA8DDgt38GIkmkajpJdQqik9WeLiEDFSmPH247B9qJnD1eS+WKWcJduinJ6+K8GRki622MlZhL6cHloYTd8epoyrWcMi1e/3GBodF8FiDlA20erA6ckD39dfobSKhIuc+2ko8ZD5zgtjJa57L/jITa0ALwuKbUQvQyTff3C4MygVPGNMLjAdZRtsfkJjT3H9xuU1UruQP4+6a1BOPVIvZTiO/9H5sXLIbJyXDbRpdDqjzFHoHzEHo0IOuzyfxzlSJxpevqrBNDZ/0YBCsK0uT4YDn9CC3YKKPbf17wDQ07sWl6gWmv3t5H++MuCfbxfdRL/7ov0vJ/0lkuSUrNfNEXZQIDAQAB";

export const BRIDGE_DIR_NAME = "nixos-browser-bridge";
export const ACTIONS_CONFIG_RELPATH = "nixos-browser-integration/actions.json";
export const PRIVACY_CONFIG_RELPATH = "nixos-browser-integration/privacy.json";

export const DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_EXTRACT_URL_TIMEOUT_MS = 30_000;
export const DEFAULT_EXTRACT_URL_SETTLE_MS = 800;

export const MAX_PDF_BYTES = 16 * 1024 * 1024;
export const MAX_DIAGNOSTIC_ENTRIES_PER_KIND = 200;

export const LOOPBACK_CONTENT_MATCHES = [
  "http://localhost/*",
  "https://localhost/*",
  "http://*.localhost/*",
  "https://*.localhost/*",
  "http://127.0.0.1/*",
  "https://127.0.0.1/*",
  "http://[::1]/*",
  "https://[::1]/*",
] as const;

export const DIAGNOSTICS_CHANNEL_TAG = "__nixos_integration_diag_v1__";

// Firefox limits host -> extension Native Messaging frames to 1 MiB.
// Keep our own guard generous for extension -> host (up to 32 MiB) while warning/guarding appropriately.
export const MAX_NATIVE_MESSAGE_BYTES = 32 * 1024 * 1024;
