import { describe, expect, test } from "bun:test";
import { classifyHiddenStyle } from "../src/extension/content/sanitize";
import {
  isBlockedUrl,
  isInspectableTab,
  isLoopbackUrl,
  sanitizeAmbientUrl,
} from "../src/shared/privacy";

describe("privacy URL blocking", () => {
  test("blocks non-HTTP schemes", () => {
    expect(isBlockedUrl("about:blank")).toBe(true);
    expect(isBlockedUrl("chrome://settings")).toBe(true);
    expect(isBlockedUrl("moz-extension://abc/popup.html")).toBe(true);
    expect(isBlockedUrl("file:///etc/passwd")).toBe(true);
    expect(isBlockedUrl("data:text/html,hi")).toBe(true);
    expect(isBlockedUrl("javascript:alert(1)")).toBe(true);
    expect(isBlockedUrl("blob:https://example.com/123")).toBe(true);
    expect(isBlockedUrl("")).toBe(true);
  });

  test("blocks 1Password and OAuth/SSO endpoints", () => {
    expect(isBlockedUrl("https://my.1password.com/vaults")).toBe(true);
    expect(isBlockedUrl("https://1password.eu/signin")).toBe(true);
    expect(isBlockedUrl("https://team.1password.ca/home")).toBe(true);
    expect(isBlockedUrl("https://login.microsoftonline.com/common/oauth2/v2.0/authorize")).toBe(
      true,
    );
    expect(isBlockedUrl("https://accounts.google.com/signin/v2/identifier")).toBe(true);
    expect(isBlockedUrl("https://accounts.google.com/v3/signin/challenge")).toBe(true);
    expect(isBlockedUrl("https://auth.example.com/oauth2/authorize?client_id=1")).toBe(true);
    expect(isBlockedUrl("https://github.com/login/oauth/authorize?scope=repo")).toBe(true);
  });

  test("allows normal HTTP(S) pages and respects custom privacy config", () => {
    expect(isBlockedUrl("https://www.nytimes.com/2026/12/06/tech/article.html")).toBe(false);
    expect(isBlockedUrl("http://localhost:3000/dashboard")).toBe(false);

    const cfg = {
      blockedDomains: ["*.mybank.example", "secret-corp.internal"],
      blockedPatterns: ["/admin/secrets"],
    };
    expect(isBlockedUrl("https://online.mybank.example/accounts", cfg)).toBe(true);
    expect(isBlockedUrl("https://mybank.example/", cfg)).toBe(true);
    expect(isBlockedUrl("https://secret-corp.internal/hr", cfg)).toBe(true);
    expect(isBlockedUrl("https://app.example.com/admin/secrets/keys", cfg)).toBe(true);
    expect(isBlockedUrl("https://app.example.com/docs", cfg)).toBe(false);
  });
});

describe("sanitizeAmbientUrl", () => {
  test("redacts sensitive query params, fragment params, and userinfo", () => {
    expect(
      sanitizeAmbientUrl(
        "https://app.example.com/callback?token=secret123&page=2&access_token=abc&code=xyz",
      ),
    ).toBe(
      "https://app.example.com/callback?token=REDACTED&page=2&access_token=REDACTED&code=REDACTED",
    );

    expect(
      sanitizeAmbientUrl(
        "https://app.example.com/app#id_token=jwt123&state=ok&api_key=k999",
      ),
    ).toBe("https://app.example.com/app#id_token=REDACTED&state=ok&api_key=REDACTED");

    expect(
      sanitizeAmbientUrl("https://user:supersecret@app.example.com/path?auth=bearer123"),
    ).toBe("https://app.example.com/path?auth=REDACTED");

    expect(
      sanitizeAmbientUrl("https://app.example.com/docs?q=nix&custom_tok=abc", {
        redactParams: ["custom_tok"],
      }),
    ).toBe("https://app.example.com/docs?q=nix&custom_tok=REDACTED");
  });
});

describe("isInspectableTab & isLoopbackUrl", () => {
  test("hard-drops incognito tabs and blocked URLs", () => {
    expect(
      isInspectableTab({ incognito: true, url: "https://example.com" }),
    ).toBe(false);
    expect(
      isInspectableTab({ incognito: false, url: "https://my.1password.com/vaults" }),
    ).toBe(false);
    expect(
      isInspectableTab({ incognito: false, url: "about:preferences" }),
    ).toBe(false);
    expect(
      isInspectableTab({ incognito: false, url: "https://example.com/article" }),
    ).toBe(true);
  });

  test("identifies strictly loopback URLs", () => {
    expect(isLoopbackUrl("http://localhost:3000/api")).toBe(true);
    expect(isLoopbackUrl("https://app.localhost:8443/")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:8080/health")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:5173/")).toBe(true);
    expect(isLoopbackUrl("https://localhost.evil.com/")).toBe(false);
    expect(isLoopbackUrl("https://example.com/")).toBe(false);
  });
});

describe("hidden-DOM style classification", () => {
  test("detects hidden CSS properties accurately", () => {
    expect(classifyHiddenStyle({ display: "none" })).toBe("subtree");
    expect(classifyHiddenStyle({ visibility: "hidden" })).toBe("subtree");
    expect(classifyHiddenStyle({ opacity: "0" })).toBe("subtree");
    expect(classifyHiddenStyle({ fontSize: "0px" })).toBe("text-only");
    expect(
      classifyHiddenStyle({
        display: "block",
        visibility: "visible",
        opacity: "1",
        fontSize: "16px",
      }),
    ).toBe(false);
  });
});
