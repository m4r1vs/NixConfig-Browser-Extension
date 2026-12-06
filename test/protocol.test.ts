import { describe, expect, test } from "bun:test";
import {
  type BrowserInstanceInfo,
  NativeMessageDecoder,
  NdjsonDecoder,
  encodeNativeMessage,
  encodeNdjson,
  isHttpUrl,
  parseTabRef,
  selectTargetBrowser,
} from "../src/shared/protocol";

describe("NativeMessageDecoder & encodeNativeMessage", () => {
  test("round-trips single and chunked frames", () => {
    const a = { type: "request", id: "1", method: "tabs.active" };
    const b = { type: "event", event: "focus", focused: true, lastFocusedAt: 42 };
    const frameA = encodeNativeMessage(a);
    const frameB = encodeNativeMessage(b);
    const combined = new Uint8Array(frameA.length + frameB.length);
    combined.set(frameA, 0);
    combined.set(frameB, frameA.length);

    const decoder = new NativeMessageDecoder();
    const out: unknown[] = [];
    // Feed byte-by-byte to stress chunk boundary handling
    for (let i = 0; i < combined.length; i++) {
      out.push(...decoder.push(combined.subarray(i, i + 1)));
    }
    expect(out).toEqual([a, b]);
  });

  test("rejects oversized frames cleanly", () => {
    const decoder = new NativeMessageDecoder(32);
    const fakeHeader = new Uint8Array(4);
    new DataView(fakeHeader.buffer).setUint32(0, 64, true);
    expect(() => decoder.push(fakeHeader)).toThrow("too large");
  });
});

describe("NdjsonDecoder", () => {
  test("reassembles partial UTF-8 lines", () => {
    const decoder = new NdjsonDecoder();
    const raw = encodeNdjson({ id: "1", text: "ÄÖÜ" }) + encodeNdjson({ id: "2" });
    expect(decoder.push(raw.slice(0, 10))).toEqual([]);
    expect(decoder.push(raw.slice(10))).toEqual([{ id: "1", text: "ÄÖÜ" }, { id: "2" }]);
  });
});

describe("isHttpUrl, parseTabRef & selectTargetBrowser", () => {
  test("validates HTTP(S) URLs strictly", () => {
    expect(isHttpUrl("https://www.nytimes.com/2026/12/03/test.html")).toBe(true);
    expect(isHttpUrl("http://localhost:8080/a")).toBe(true);
    expect(isHttpUrl("about:blank")).toBe(false);
    expect(isHttpUrl("chrome://extensions")).toBe(false);
    expect(isHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isHttpUrl("https://example.com/\nbad")).toBe(false);
  });

  test("parses qualified and bare tab refs", () => {
    expect(parseTabRef("zen:42")).toEqual({ browser: "zen", tabId: 42 });
    expect(parseTabRef("HELIUM:1089")).toEqual({ browser: "helium", tabId: 1089 });
    expect(parseTabRef("17")).toEqual({ tabId: 17 });
    expect(parseTabRef("zen:-1")).toBeNull();
    expect(parseTabRef("zen:abc")).toBeNull();
    expect(parseTabRef(":42")).toBeNull();
    expect(parseTabRef("")).toBeNull();
  });

  test("prefers focused browser, then most recently focused, then explicit filter", () => {
    const zen: BrowserInstanceInfo = {
      browser: "zen",
      browserName: "Zen Browser",
      version: "1.25b",
      extensionVersion: "0.2.0",
      features: ["core", "extract", "read"],
      pid: 100,
      browserPid: 99,
      socketPath: "/tmp/zen.sock",
      focused: false,
      lastFocusedAt: 2000,
      connectedAt: 1000,
      activeTab: null,
    };
    const helium: BrowserInstanceInfo = {
      browser: "helium",
      browserName: "Helium",
      version: "0.22",
      extensionVersion: "0.2.0",
      features: ["core", "extract", "read"],
      pid: 200,
      browserPid: 199,
      socketPath: "/tmp/helium.sock",
      focused: true,
      lastFocusedAt: 1500,
      connectedAt: 1100,
      activeTab: null,
    };

    expect(selectTargetBrowser([zen, helium])?.browser).toBe("helium");
    expect(selectTargetBrowser([zen, { ...helium, focused: false }])?.browser).toBe("zen");
    expect(selectTargetBrowser([zen, helium], "zen")?.browser).toBe("zen");
    expect(selectTargetBrowser([zen, helium], "firefox")).toBeNull();
  });
});
