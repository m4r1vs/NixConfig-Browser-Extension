import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { callActiveBrowser, callAllBrowsers, discoverBrowsers } from "../src/cli/client";
import { NativeBridgeHost, classifyBrowserProcess } from "../src/host/bridge";
import type { RpcRequest, WireMessage } from "../src/shared/protocol";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nixos-bridge-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OS browser process classification", () => {
  test("distinguishes Zen and Helium from Firefox and Chromium", () => {
    expect(
      classifyBrowserProcess(".zen-beta-wrapp", "/nix/store/xxx-zen-beta/bin/zen-beta"),
    ).toEqual({ browser: "zen", browserName: "Zen Browser" });
    expect(
      classifyBrowserProcess("helium", "/nix/store/xxx-helium-0.22/bin/helium --load-extension=..."),
    ).toEqual({ browser: "helium", browserName: "Helium" });
    expect(classifyBrowserProcess("firefox", "/usr/bin/firefox")).toEqual({
      browser: "firefox",
      browserName: "Firefox",
    });
    expect(classifyBrowserProcess("chromium", "/usr/bin/chromium")).toEqual({
      browser: "chromium",
      browserName: "Chromium",
    });
    expect(classifyBrowserProcess("bun", "/nix/store/xxx/bin/bun test")).toBeNull();
  });
});

describe("NativeBridgeHost <-> BridgeClient end-to-end", () => {
  test("preserves OS browser identity across hello, sends host-identity, and caches sanitized activeTab", async () => {
    const sockDir = makeTempDir();
    const sentToExt: WireMessage[] = [];

    const host = new NativeBridgeHost({
      socketDir: sockDir,
      pid: 3001,
      osIdentity: {
        browser: "zen",
        browserName: "Zen Browser",
        browserPid: 4242,
      },
      sendNative: (msg) => sentToExt.push(msg),
    });

    host.start();
    try {
      // Simulate Zen's extension reporting "firefox" from runtime.getBrowserInfo()
      await host.handleNativeMessage({
        type: "event",
        event: "hello",
        meta: {
          browser: "firefox",
          browserName: "Firefox",
          version: "161.0",
          extensionVersion: "0.2.0",
          features: ["core", "extract", "read", "history", "diagnostics", "actions"],
        },
        focused: true,
        lastFocusedAt: 5000,
        activeTab: {
          id: 42,
          windowId: 1,
          url: "https://example.com/docs?token=secret99&section=intro",
          title: "Docs",
        },
      });

      const info = host.getInstanceInfo();
      expect(info.browser).toBe("zen");
      expect(info.browserName).toBe("Zen Browser");
      expect(info.browserPid).toBe(4242);
      expect(info.version).toBe("161.0");
      expect(info.activeTab).toEqual({
        id: 42,
        windowId: 1,
        url: "https://example.com/docs?token=REDACTED&section=intro",
        title: "Docs",
      });

      // Host must notify extension of authoritative identity.
      expect(sentToExt).toContainEqual(
        expect.objectContaining({
          type: "event",
          event: "host-identity",
          browser: "zen",
          browserName: "Zen Browser",
        }),
      );

      // Blocked URL in active-tab event must clear cached activeTab to null.
      await host.handleNativeMessage({
        type: "event",
        event: "active-tab",
        tab: {
          id: 43,
          windowId: 1,
          url: "https://my.1password.com/vaults",
          title: "1Password",
        },
      });
      expect(host.getInstanceInfo().activeTab).toBeNull();

      // Normal active-tab event updates cached state via host.info.
      await host.handleNativeMessage({
        type: "event",
        event: "active-tab",
        tab: {
          id: 44,
          windowId: 1,
          url: "https://nixos.org/manual",
          title: "NixOS Manual",
        },
      });
      const live = await discoverBrowsers(sockDir, false);
      expect(live[0]?.browser).toBe("zen");
      expect(live[0]?.browserPid).toBe(4242);
      expect(live[0]?.activeTab?.url).toBe("https://nixos.org/manual");
    } finally {
      host.stop();
    }
  });

  test("multiplexes RPC calls, fans out via callAllBrowsers, tracks focus, and prunes dead sockets", async () => {
    const sockDir = makeTempDir();
    // Drop a stale socket file to verify automatic pruning
    const staleSock = path.join(sockDir, "bridge-999999.sock");
    writeFileSync(staleSock, "");

    const zenHost = new NativeBridgeHost({
      socketDir: sockDir,
      pid: 1001,
      osIdentity: null,
      sendNative: (msg) => {
        if (msg.type === "request") {
          const req = msg as RpcRequest;
          queueMicrotask(() => {
            if (req.method === "tabs.active") {
              void zenHost.handleNativeMessage({
                type: "response",
                id: req.id,
                ok: true,
                result: {
                  tab: {
                    id: 7,
                    windowId: 1,
                    url: "https://www.nytimes.com/2026/12/03/magazine/ai-chatbots-human-language.html",
                    title: "Should We Be Talking About A.I. Like It's a Person?",
                    active: true,
                    pinned: false,
                    incognito: false,
                    isHttp: true,
                    discarded: false,
                    audible: false,
                    muted: false,
                    browser: "zen",
                  },
                },
              });
            }
          });
        }
      },
    });

    const heliumHost = new NativeBridgeHost({
      socketDir: sockDir,
      pid: 1002,
      osIdentity: null,
      sendNative: (msg) => {
        if (msg.type === "request") {
          const req = msg as RpcRequest;
          queueMicrotask(() => {
            if (req.method === "tabs.active") {
              void heliumHost.handleNativeMessage({
                type: "response",
                id: req.id,
                ok: true,
                result: {
                  tab: {
                    id: 3,
                    windowId: 2,
                    url: "https://example.org/helium-page",
                    title: "Helium Page",
                    active: true,
                    pinned: false,
                    incognito: false,
                    isHttp: true,
                    discarded: false,
                    audible: false,
                    muted: false,
                    browser: "helium",
                  },
                },
              });
            }
          });
        }
      },
    });

    zenHost.start();
    heliumHost.start();

    try {
      await zenHost.handleNativeMessage({
        type: "event",
        event: "hello",
        meta: {
          browser: "zen",
          browserName: "Zen Browser",
          version: "1.25b",
          extensionVersion: "0.2.0",
          features: ["core", "extract", "read", "actions"],
        },
        focused: false,
        lastFocusedAt: 2000,
      });

      await heliumHost.handleNativeMessage({
        type: "event",
        event: "hello",
        meta: {
          browser: "helium",
          browserName: "Helium",
          version: "0.22.5.1",
          extensionVersion: "0.2.0",
          features: ["core", "extract", "read", "actions"],
        },
        focused: true,
        lastFocusedAt: 1500,
      });

      const live = await discoverBrowsers(sockDir, true);
      expect(live.length).toBe(2);
      expect(existsSync(staleSock)).toBe(false);

      // Fan-out reaches both connected browsers
      const all = await callAllBrowsers("tabs.active", {}, { bridgeDir: sockDir });
      expect(all.length).toBe(2);
      expect(all.every((o) => o.ok)).toBe(true);

      // Helium is focused, so default target picks Helium
      const res1 = await callActiveBrowser("tabs.active", {}, { bridgeDir: sockDir });
      expect(res1.target.browser).toBe("helium");
      expect((res1.result as { tab: { url: string } }).tab.url).toBe(
        "https://example.org/helium-page",
      );

      // Explicit --browser zen overrides focus
      const res2 = await callActiveBrowser(
        "tabs.active",
        {},
        { bridgeDir: sockDir, browser: "zen" },
      );
      expect(res2.target.browser).toBe("zen");
      expect((res2.result as { tab: { url: string } }).tab.url).toContain("nytimes.com");

      // After Helium loses focus, Zen wins via newer lastFocusedAt
      await heliumHost.handleNativeMessage({
        type: "event",
        event: "focus",
        focused: false,
        lastFocusedAt: 1500,
      });
      const res3 = await callActiveBrowser("tabs.active", {}, { bridgeDir: sockDir });
      expect(res3.target.browser).toBe("zen");
    } finally {
      zenHost.stop();
      heliumHost.stop();
      expect(existsSync(zenHost.socketPath)).toBe(false);
    }
  });

  test("handles actions.list with showInPopup, selection context, page-context input, and whitelisted actions.run", async () => {
    const dir = makeTempDir();
    const actionsPath = path.join(dir, "actions.json");
    writeFileSync(
      actionsPath,
      JSON.stringify({
        actions: {
          "test.echo": {
            label: "Echo JSON",
            contextLabel: "Echo Link",
            description: "Echoes article title",
            input: "extracted-article",
            contexts: ["link"],
            notifyTag: "test-echo",
            command: [
              process.execPath,
              "-e",
              "const input = await new Response(Bun.stdin.stream()).json(); console.log(JSON.stringify({ ok: true, message: 'Got ' + input.title }));",
            ],
          },
          "hey-computer.ask": {
            label: "Ask Computer...",
            contextLabel: "Ask Computer...",
            description: "Open Ask Computer with page or selection context",
            input: "page-context",
            contexts: ["page", "selection", "link"],
            showInPopup: false,
            command: [
              process.execPath,
              "-e",
              "const input = await new Response(Bun.stdin.stream()).json(); console.log(JSON.stringify({ ok: true, message: 'Ask ' + input.contextKind }));",
            ],
          },
        },
      }),
    );

    const replies: WireMessage[] = [];
    const host = new NativeBridgeHost({
      socketDir: dir,
      pid: 2001,
      osIdentity: null,
      actionsConfigPath: actionsPath,
      sendNative: (msg) => replies.push(msg),
    });

    await host.handleNativeMessage({ type: "request", id: "r1", method: "actions.list" });
    expect(replies[0]).toMatchObject({
      type: "response",
      id: "r1",
      ok: true,
      result: {
        actions: [
          {
            id: "test.echo",
            label: "Echo JSON",
            contextLabel: "Echo Link",
            description: "Echoes article title",
            input: "extracted-article",
            contexts: ["link"],
            showInPopup: true,
            notifyTag: "test-echo",
          },
          {
            id: "hey-computer.ask",
            label: "Ask Computer...",
            contextLabel: "Ask Computer...",
            input: "page-context",
            contexts: ["page", "selection", "link"],
            showInPopup: false,
          },
        ],
      },
    });

    await host.handleNativeMessage({
      type: "request",
      id: "r2",
      method: "actions.run",
      params: { actionId: "test.echo", payload: { title: "NYT Essay" } },
    });
    expect(replies[1]).toMatchObject({
      type: "response",
      id: "r2",
      ok: true,
      result: {
        ok: true,
        actionId: "test.echo",
        exitCode: 0,
        message: "Got NYT Essay",
      },
    });

    await host.handleNativeMessage({
      type: "request",
      id: "r3",
      method: "actions.run",
      params: { actionId: "hey-computer.ask", payload: { contextKind: "selection" } },
    });
    expect(replies[2]).toMatchObject({
      type: "response",
      id: "r3",
      ok: true,
      result: {
        ok: true,
        actionId: "hey-computer.ask",
        exitCode: 0,
        message: "Ask selection",
      },
    });

    // Unregistered actions must be rejected
    await host.handleNativeMessage({
      type: "request",
      id: "r4",
      method: "actions.run",
      params: { actionId: "evil.arbitrary", payload: {} },
    });
    expect(replies[3]).toMatchObject({
      type: "response",
      id: "r4",
      ok: true,
      result: {
        ok: false,
        exitCode: 127,
      },
    });
  });
});
