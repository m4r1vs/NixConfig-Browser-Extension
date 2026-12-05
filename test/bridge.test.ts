import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { callActiveBrowser, discoverBrowsers } from "../src/cli/client";
import { NativeBridgeHost } from "../src/host/bridge";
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

describe("NativeBridgeHost <-> BridgeClient end-to-end", () => {
  test("multiplexes RPC calls, tracks focus across two browsers, and prunes dead sockets", async () => {
    const sockDir = makeTempDir();
    // Drop a stale socket file to verify automatic pruning
    const staleSock = path.join(sockDir, "bridge-999999.sock");
    writeFileSync(staleSock, "");

    const sentZen: WireMessage[] = [];
    const zenHost = new NativeBridgeHost({
      socketDir: sockDir,
      pid: 1001,
      sendNative: (msg) => {
        sentZen.push(msg);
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
          browserName: "Zen",
          version: "1.25b",
          extensionVersion: "0.1.0",
          features: ["core", "extract", "actions"],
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
          extensionVersion: "0.1.0",
          features: ["core", "extract", "actions"],
        },
        focused: true,
        lastFocusedAt: 1500,
      });

      const live = await discoverBrowsers(sockDir, true);
      expect(live.length).toBe(2);
      expect(existsSync(staleSock)).toBe(false);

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

  test("handles extension-initiated actions.list and whitelisted actions.run", async () => {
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
        },
      }),
    );

    const replies: WireMessage[] = [];
    const host = new NativeBridgeHost({
      socketDir: dir,
      pid: 2001,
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
            notifyTag: "test-echo",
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

    // Unregistered actions must be rejected
    await host.handleNativeMessage({
      type: "request",
      id: "r3",
      method: "actions.run",
      params: { actionId: "evil.arbitrary", payload: {} },
    });
    expect(replies[2]).toMatchObject({
      type: "response",
      id: "r3",
      ok: true,
      result: {
        ok: false,
        exitCode: 127,
      },
    });
  });
});
