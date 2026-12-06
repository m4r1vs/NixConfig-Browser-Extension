export interface PrivacyConfig {
  blockedDomains?: string[];
  blockedPatterns?: string[];
  redactParams?: string[];
}

const DEFAULT_BLOCKED_DOMAINS = [
  "1password.com",
  "1password.eu",
  "1password.ca",
  "login.microsoftonline.com",
];

const DEFAULT_REDACT_PARAMS = [
  "token",
  "access_token",
  "id_token",
  "code",
  "secret",
  "api_key",
  "auth",
];

function isValidHttpUrl(url: string | undefined | null): URL | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeDomainRule(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\*\./, "").replace(/^\./, "");
}

function hostMatchesDomain(hostname: string, domainRule: string): boolean {
  const rule = normalizeDomainRule(domainRule);
  if (!rule) return false;
  return hostname === rule || hostname.endsWith(`.${rule}`);
}

export function isLoopbackUrl(url: string | undefined | null): boolean {
  const parsed = isValidHttpUrl(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

export function isBlockedUrl(
  url: string | undefined | null,
  config?: PrivacyConfig,
): boolean {
  const parsed = isValidHttpUrl(url);
  if (!parsed) return true;

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  for (const domain of DEFAULT_BLOCKED_DOMAINS) {
    if (hostMatchesDomain(host, domain)) {
      return true;
    }
  }

  // OAuth / SSO sign-in endpoints
  if (
    pathname.includes("/oauth2/") ||
    pathname === "/oauth2" ||
    pathname.includes("/oauth/authorize") ||
    (host === "accounts.google.com" &&
      (pathname.startsWith("/signin") ||
        pathname.startsWith("/v3/signin") ||
        pathname.startsWith("/o/oauth2")))
  ) {
    return true;
  }

  if (config?.blockedDomains) {
    for (const domain of config.blockedDomains) {
      if (typeof domain === "string" && hostMatchesDomain(host, domain)) {
        return true;
      }
    }
  }

  if (config?.blockedPatterns) {
    const full = parsed.href;
    for (const pattern of config.blockedPatterns) {
      if (typeof pattern !== "string" || !pattern.trim()) continue;
      const trimmed = pattern.trim();
      try {
        if (new RegExp(trimmed, "i").test(full)) {
          return true;
        }
      } catch {
        if (full.toLowerCase().includes(trimmed.toLowerCase())) {
          return true;
        }
      }
    }
  }

  return false;
}

function buildRedactSet(config?: PrivacyConfig): Set<string> {
  const set = new Set<string>(DEFAULT_REDACT_PARAMS);
  if (config?.redactParams) {
    for (const param of config.redactParams) {
      if (typeof param === "string" && param.trim()) {
        set.add(param.trim().toLowerCase());
      }
    }
  }
  return set;
}

function redactParamString(raw: string, redactSet: Set<string>): string {
  return raw
    .split("&")
    .map((part) => {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) return part;
      const rawKey = part.slice(0, eqIdx);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key if malformed percent-encoding.
      }
      if (redactSet.has(decodedKey.toLowerCase())) {
        return `${rawKey}=REDACTED`;
      }
      return part;
    })
    .join("&");
}

export function sanitizeAmbientUrl(url: string, config?: PrivacyConfig): string {
  const parsed = isValidHttpUrl(url);
  if (!parsed) return url;

  const redactSet = buildRedactSet(config);

  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
  }

  if (parsed.search && parsed.search.length > 1) {
    const rawQuery = parsed.search.slice(1);
    parsed.search = `?${redactParamString(rawQuery, redactSet)}`;
  }

  if (parsed.hash && parsed.hash.length > 1) {
    const rawHash = parsed.hash.slice(1);
    const qIdx = rawHash.indexOf("?");
    if (qIdx !== -1) {
      const prefix = rawHash.slice(0, qIdx + 1);
      const queryPart = rawHash.slice(qIdx + 1);
      parsed.hash = `#${prefix}${redactParamString(queryPart, redactSet)}`;
    } else if (rawHash.includes("=")) {
      parsed.hash = `#${redactParamString(rawHash, redactSet)}`;
    }
  }

  return parsed.toString();
}

export interface InspectableTabLike {
  incognito?: boolean;
  url?: string;
  pendingUrl?: string;
}

export function isInspectableTab(
  tab: InspectableTabLike | null | undefined,
  config?: PrivacyConfig,
): boolean {
  if (!tab) return false;
  if (tab.incognito === true) return false;
  const url = (tab.url || tab.pendingUrl || "").trim();
  if (!isValidHttpUrl(url)) return false;
  if (isBlockedUrl(url, config)) return false;
  return true;
}
