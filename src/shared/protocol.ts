import { MAX_NATIVE_MESSAGE_BYTES } from "./constants";
import type { PrivacyConfig } from "./privacy";

export type BrowserKind = "zen" | "firefox" | "helium" | "chromium" | "unknown";

export interface BrowserMeta {
  browser: BrowserKind;
  browserName: string;
  version: string;
  extensionVersion: string;
  features: string[];
}

export interface ActiveTabSummary {
  id: number;
  windowId: number;
  url: string;
  title: string;
}

export interface BrowserInstanceInfo extends BrowserMeta {
  pid: number;
  browserPid?: number;
  socketPath: string;
  focused: boolean;
  lastFocusedAt: number;
  connectedAt: number;
  activeTab: ActiveTabSummary | null;
}

export interface TabInfo {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  visible?: boolean;
  pinned: boolean;
  incognito: boolean;
  isHttp: boolean;
  discarded: boolean;
  audible: boolean;
  muted: boolean;
  status?: string;
  groupId?: number;
  containerId?: string;
  containerName?: string;
  browser: BrowserKind;
  lastAccessed?: number;
}

export interface PinnedTabInfo {
  id: number;
  windowId: number;
  browser: BrowserKind;
  label: string;
  customLabel?: string;
  title: string;
  url: string;
  iconPath?: string;
  active: boolean;
  discarded: boolean;
  isEssential: boolean;
  spaceId?: string;
  spaceName?: string;
  spaceIcon?: string;
  isActiveSpace?: boolean;
  folderPath?: string;
  spaceOrder?: number;
  orderIndex?: number;
}

export interface ExtractedArticle {
  url: string;
  title: string;
  markdown: string;
  author: string;
  published: string;
  site: string;
  domain: string;
  description: string;
  image: string;
  lang: string;
  wordCount: number;
  browser: BrowserKind;
  extractedAt: string;
}

export type PageReadMode =
  | "auto"
  | "article"
  | "text"
  | "viewport"
  | "selection"
  | "links"
  | "media";

export interface PageSelectionInfo {
  text: string;
  context: string;
}

export interface PageViewportInfo {
  scrollY: number;
  scrollHeight: number;
  viewportHeight: number;
  percent: number;
}

export interface PageLinkInfo {
  text: string;
  href: string;
}

export interface PageHeadingInfo {
  level: number;
  text: string;
}

export interface MediaPlaybackInfo {
  currentTime: number;
  formattedTime: string;
  duration: number;
  paused: boolean;
  title?: string;
  chapter?: string;
  videoId?: string;
  url: string;
}

export interface PageReadResult {
  tabId: number;
  windowId: number;
  browser: BrowserKind;
  url: string;
  canonicalUrl?: string;
  title: string;
  mode: PageReadMode;
  extractedMode: string;
  containerId?: string;
  containerName?: string;
  contentType: string;
  isPdf: boolean;
  pdfBase64?: string | null;
  pdfBytes?: number | null;
  markdown: string;
  text: string;
  selection?: PageSelectionInfo | null;
  viewport?: PageViewportInfo | null;
  links?: PageLinkInfo[];
  headings?: PageHeadingInfo[];
  media?: MediaPlaybackInfo | null;
  author: string;
  published: string;
  site: string;
  domain: string;
  description: string;
  wordCount: number;
  truncated: boolean;
  extractedAt: string;
}

export interface TabSearchMatch {
  tab: TabInfo;
  matchedIn: ("title" | "url" | "content")[];
  snippet?: string;
}

export interface ScreenshotResult {
  tabId: number;
  windowId: number;
  browser: BrowserKind;
  url: string;
  title: string;
  mimeType: "image/png";
  dataBase64: string;
}

export interface HistoryEntry {
  url: string;
  title: string;
  lastVisitTime: number;
  visitCount: number;
  browser: BrowserKind;
}

export interface HistoryVisit {
  visitTime: number;
  transition: string;
}

export interface DiagnosticErrorEntry {
  timestamp: number;
  tabId: number;
  browser: BrowserKind;
  pageUrl: string;
  kind: "console" | "network";
  level: "error" | "warn";
  message: string;
  source?: string;
  url?: string;
  method?: string;
  resourceType?: string;
  statusCode?: number;
  error?: string;
}

export type ActionInputKind = "none" | "active-tab" | "extracted-article" | "page-context";
export type ActionContextKind = "link" | "page" | "selection";

export interface ActionDescriptor {
  id: string;
  label: string;
  description: string;
  input: ActionInputKind;
  contextLabel?: string;
  contexts?: ActionContextKind[];
  showInPopup?: boolean;
  notifyTag?: string;
}

export interface PageContextPayload {
  contextKind: "page" | "selection" | "link";
  browser: BrowserKind;
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  containerName?: string;
  selectionText?: string;
  selectionContext?: string;
  linkUrl?: string;
  markdown?: string;
  text?: string;
}

export interface ActionRunResult {
  ok: boolean;
  actionId: string;
  exitCode: number;
  message: string;
  data?: unknown;
}

// --- RPC & Native Messaging Wire Protocol ---

export interface RpcRequest {
  type: "request";
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcSuccess {
  type: "response";
  id: string;
  ok: true;
  result: unknown;
}

export interface RpcError {
  type: "response";
  id: string;
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type RpcResponse = RpcSuccess | RpcError;

export type BridgeEvent =
  | {
      type: "event";
      event: "hello";
      meta: BrowserMeta;
      focused: boolean;
      lastFocusedAt: number;
      activeTab?: ActiveTabSummary | null;
    }
  | {
      type: "event";
      event: "focus";
      focused: boolean;
      lastFocusedAt: number;
    }
  | {
      type: "event";
      event: "active-tab";
      tab: ActiveTabSummary | null;
    }
  | {
      type: "event";
      event: "host-identity";
      browser: BrowserKind;
      browserName: string;
      privacyConfig?: PrivacyConfig;
    };

export type WireMessage = RpcRequest | RpcResponse | BridgeEvent;

export function isHttpUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export interface ParsedTabRef {
  browser?: string;
  tabId: number;
}

export function parseTabRef(ref: string): ParsedTabRef | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    const browser = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const idPart = trimmed.slice(colonIdx + 1).trim();
    if (!browser || !/^\d+$/.test(idPart)) return null;
    const tabId = Number(idPart);
    if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
    return { browser, tabId };
  }
  if (!/^\d+$/.test(trimmed)) return null;
  const tabId = Number(trimmed);
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  return { tabId };
}

// --- Native Messaging 4-byte Little-Endian Length-Prefixed Framing ---

export function encodeNativeMessage(message: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(message));
  if (body.byteLength > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(
      `Native message exceeds limit (${body.byteLength} > ${MAX_NATIVE_MESSAGE_BYTES} bytes)`,
    );
  }
  const frame = new Uint8Array(4 + body.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
}

export class NativeMessageDecoder {
  private buffer: Uint8Array = new Uint8Array(0);
  private readonly maxBytes: number;

  constructor(maxBytes: number = MAX_NATIVE_MESSAGE_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength === 0) return [];
    const combined = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    combined.set(this.buffer, 0);
    combined.set(chunk, this.buffer.byteLength);
    this.buffer = combined;

    const messages: unknown[] = [];
    let offset = 0;

    while (this.buffer.byteLength - offset >= 4) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 4);
      const length = view.getUint32(0, true);
      if (length > this.maxBytes) {
        this.buffer = new Uint8Array(0);
        throw new Error(`Incoming native message too large (${length} > ${this.maxBytes} bytes)`);
      }
      if (this.buffer.byteLength - offset - 4 < length) {
        break;
      }
      const start = offset + 4;
      const end = start + length;
      const payload = new TextDecoder().decode(this.buffer.subarray(start, end));
      messages.push(JSON.parse(payload));
      offset = end;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return messages;
  }
}

// --- NDJSON Line Framing for Local Unix Domain Sockets ---

export class NdjsonDecoder {
  private remainder = "";

  push(chunk: string | Uint8Array): unknown[] {
    const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    this.remainder += text;
    const out: unknown[] = [];
    let idx = this.remainder.indexOf("\n");
    while (idx !== -1) {
      const line = this.remainder.slice(0, idx).trim();
      this.remainder = this.remainder.slice(idx + 1);
      if (line) {
        out.push(JSON.parse(line));
      }
      idx = this.remainder.indexOf("\n");
    }
    return out;
  }
}

export function encodeNdjson(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

// --- Multi-browser target selection ---

export function selectTargetBrowser(
  instances: BrowserInstanceInfo[],
  preferredBrowser?: string,
): BrowserInstanceInfo | null {
  if (instances.length === 0) return null;

  let candidates = instances;
  if (preferredBrowser) {
    const wanted = preferredBrowser.trim().toLowerCase();
    const filtered = instances.filter(
      (i) => i.browser.toLowerCase() === wanted || i.browserName.toLowerCase().includes(wanted),
    );
    if (filtered.length === 0) return null;
    candidates = filtered;
  }

  const sorted = [...candidates].sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.lastFocusedAt !== b.lastFocusedAt) return b.lastFocusedAt - a.lastFocusedAt;
    if (a.connectedAt !== b.connectedAt) return b.connectedAt - a.connectedAt;
    return a.pid - b.pid;
  });

  return sorted[0] ?? null;
}
