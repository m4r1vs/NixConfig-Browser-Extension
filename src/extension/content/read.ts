import Defuddle from "defuddle/full";
import type {
  MediaPlaybackInfo,
  PageHeadingInfo,
  PageLinkInfo,
  PageReadMode,
  PageReadResult,
  PageSelectionInfo,
  PageViewportInfo,
} from "../../shared/protocol";
import { isElementHiddenLive, sanitizeDocumentForExtraction } from "./sanitize";

export interface ContentReadOptions {
  mode?: PageReadMode;
  maxChars?: number;
}

export type RawContentReadResult =
  | {
      ok: true;
      page: Omit<PageReadResult, "tabId" | "windowId" | "browser" | "containerId" | "containerName">;
    }
  | {
      ok: false;
      error: string;
    };

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIALOG",
  "DIV",
  "DL",
  "DT",
  "FIELDSET",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HGROUP",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TR",
  "UL",
]);

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function formatSeconds(rawSeconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(rawSeconds) ? rawSeconds : 0));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function getCanonicalUrl(): string | undefined {
  const raw = document.querySelector('link[rel="canonical"]')?.getAttribute("href")?.trim();
  if (!raw) return undefined;
  try {
    return new URL(raw, window.location.href).href;
  } catch {
    return undefined;
  }
}

function getViewportInfo(): PageViewportInfo {
  const scrollY = Math.round(window.scrollY || document.documentElement.scrollTop || 0);
  const viewportHeight = Math.round(
    window.innerHeight || document.documentElement.clientHeight || 0,
  );
  const scrollHeight = Math.max(
    viewportHeight,
    Math.round(document.documentElement.scrollHeight || document.body?.scrollHeight || 0),
  );
  const maxScroll = Math.max(1, scrollHeight - viewportHeight);
  const percent =
    scrollHeight <= viewportHeight
      ? 100
      : Math.min(100, Math.max(0, Math.round((scrollY / maxScroll) * 100)));
  return { scrollY, scrollHeight, viewportHeight, percent };
}

function getSelectionInfo(): PageSelectionInfo | null {
  const sel = window.getSelection();
  const text = sel?.toString().trim() ?? "";
  if (!text) return null;

  let context = text;
  const anchorEl =
    sel?.anchorNode?.nodeType === 1
      ? (sel.anchorNode as Element)
      : sel?.anchorNode?.parentElement ?? null;
  const container = anchorEl?.closest("p, li, blockquote, td, section, article, div");
  const containerText = (container?.textContent || "").replace(/\s+/g, " ").trim();
  if (containerText.length > text.length) {
    const idx = containerText.indexOf(text);
    if (idx !== -1) {
      const start = Math.max(0, idx - 240);
      const end = Math.min(containerText.length, idx + text.length + 240);
      context = containerText.slice(start, end).trim();
    } else {
      context = containerText.slice(0, 600);
    }
  }

  return { text, context };
}

function extractHeadings(doc: Document): PageHeadingInfo[] {
  const headings: PageHeadingInfo[] = [];
  for (const el of Array.from(doc.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const level = Number(el.tagName.slice(1));
    if (level >= 1 && level <= 6) {
      headings.push({ level, text });
    }
    if (headings.length >= 100) break;
  }
  return headings;
}

function extractLinks(doc: Document): PageLinkInfo[] {
  const seen = new Set<string>();
  const links: PageLinkInfo[] = [];
  for (const el of Array.from(doc.querySelectorAll("a[href]"))) {
    const rawHref = el.getAttribute("href")?.trim();
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:")) continue;
    let href: string;
    try {
      const parsed = new URL(rawHref, window.location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      href = parsed.href;
    } catch {
      continue;
    }
    if (seen.has(href)) continue;
    seen.add(href);
    const text = (el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "")
      .replace(/\s+/g, " ")
      .trim();
    links.push({ text: text || href, href });
    if (links.length >= 200) break;
  }
  return links;
}

function extractStructuredText(root: Node | null): string {
  if (!root) return "";
  const chunks: string[] = [];

  const pushNewline = (count = 1) => {
    const last = chunks[chunks.length - 1] ?? "";
    const trailing = last.match(/\n+$/)?.[0].length ?? 0;
    if (trailing < count) {
      chunks.push("\n".repeat(count - trailing));
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const value = (node.nodeValue || "").replace(/\s+/g, " ");
      if (value.trim()) {
        const last = chunks[chunks.length - 1] ?? "";
        if (last && !last.endsWith("\n") && !last.endsWith(" ") && !value.startsWith(" ")) {
          chunks.push(" ");
        }
        chunks.push(value.trim());
      }
      return;
    }

    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();

    if (tag === "BR") {
      chunks.push("\n");
      return;
    }

    if (tag === "PRE") {
      const preText = (el.textContent || "").trim();
      if (preText) {
        pushNewline(2);
        chunks.push("```\n");
        chunks.push(preText);
        chunks.push("\n```");
        pushNewline(2);
      }
      return;
    }

    if (tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") {
      const headingText = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (headingText) {
        const level = Number(tag.slice(1));
        pushNewline(2);
        chunks.push(`${"#".repeat(level)} ${headingText}`);
        pushNewline(2);
      }
      return;
    }

    if (tag === "LI") {
      pushNewline(1);
      chunks.push("- ");
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
      pushNewline(1);
      return;
    }

    if (tag === "TR") {
      const cells = Array.from(el.children)
        .filter((c) => c.tagName === "TD" || c.tagName === "TH")
        .map((c) => (c.textContent || "").replace(/\s+/g, " ").trim())
        .filter((c) => c.length > 0);
      if (cells.length > 0) {
        pushNewline(1);
        chunks.push(cells.join(" | "));
        pushNewline(1);
      }
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) pushNewline(tag === "P" || tag === "ARTICLE" || tag === "SECTION" ? 2 : 1);

    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }

    if (isBlock) pushNewline(tag === "P" || tag === "ARTICLE" || tag === "SECTION" ? 2 : 1);
  };

  walk(root);

  return chunks
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractViewportText(): string {
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  if (!document.body || vh <= 0 || vw <= 0) return "";

  const lines: string[] = [];
  const seenBlocks = new Set<Element>();

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const value = (node.nodeValue || "").trim();
      if (!value) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;

      // Reject nodes inside any hidden ancestor.
      let cur: Element | null = parent;
      while (cur && cur !== document.documentElement) {
        const hidden = isElementHiddenLive(cur, window);
        if (hidden === "subtree") return NodeFilter.FILTER_REJECT;
        if (hidden === "text-only" && cur === parent) return NodeFilter.FILTER_REJECT;
        cur = cur.parentElement;
      }

      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return NodeFilter.FILTER_REJECT;
      if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let currentBlock: Element | null = null;
  let currentParts: string[] = [];

  const flush = () => {
    const joined = currentParts.join(" ").replace(/\s+/g, " ").trim();
    if (joined) lines.push(joined);
    currentParts = [];
  };

  let node: Node | null = walker.nextNode();
  while (node) {
    const text = (node.nodeValue || "").replace(/\s+/g, " ").trim();
    const block =
      node.parentElement?.closest("h1, h2, h3, h4, h5, h6, p, li, tr, pre, blockquote, div, section, article") ??
      node.parentElement;
    if (block !== currentBlock) {
      flush();
      currentBlock = block;
      if (block) seenBlocks.add(block);
    }
    if (text) currentParts.push(text);
    node = walker.nextNode();
  }
  flush();

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractYouTubeVideoId(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host === "youtu.be") {
      return parsed.pathname.replace(/^\/+/, "").split("/")[0] || undefined;
    }
    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      const v = parsed.searchParams.get("v");
      if (v) return v;
      const shorts = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([^/?#]+)/);
      if (shorts?.[1]) return shorts[1];
    }
  } catch {
    // Ignore URL parse error.
  }
  return undefined;
}

function extractMediaInfo(): MediaPlaybackInfo | null {
  const videos = Array.from(document.querySelectorAll<HTMLVideoElement>("video"));
  const audios = Array.from(document.querySelectorAll<HTMLAudioElement>("audio"));
  const candidates: HTMLMediaElement[] = [...videos, ...audios];
  if (candidates.length === 0) return null;

  // Prefer actively playing media, then media with duration > 0, then first element.
  const active =
    candidates.find((m) => !m.paused && m.readyState > 0) ??
    candidates.find((m) => Number.isFinite(m.duration) && m.duration > 0) ??
    candidates[0]!;

  const currentTime = Number.isFinite(active.currentTime) ? active.currentTime : 0;
  const duration = Number.isFinite(active.duration) ? active.duration : 0;
  const videoId = extractYouTubeVideoId(window.location.href);

  let title = document.title.trim();
  let chapter: string | undefined;

  if (videoId) {
    const ytTitle =
      document.querySelector("h1.ytd-watch-metadata yt-formatted-string")?.textContent?.trim() ||
      document.querySelector("h1.ytd-watch-metadata")?.textContent?.trim() ||
      document.querySelector('meta[name="title"]')?.getAttribute("content")?.trim();
    if (ytTitle) {
      title = ytTitle;
    } else {
      title = title.replace(/\s*-\s*YouTube$/i, "").trim();
    }

    const ytChapter = document
      .querySelector(".ytp-chapter-title-content")
      ?.textContent?.trim();
    if (ytChapter) {
      chapter = ytChapter;
    }
  }

  return {
    currentTime: Math.round(currentTime * 10) / 10,
    formattedTime: formatSeconds(currentTime),
    duration: Math.round(duration * 10) / 10,
    paused: Boolean(active.paused),
    ...(title ? { title } : {}),
    ...(chapter ? { chapter } : {}),
    ...(videoId ? { videoId } : {}),
    url: window.location.href,
  };
}

function isEmbeddedPdfDocument(): boolean {
  if ((document.contentType || "").toLowerCase().includes("application/pdf")) {
    return true;
  }
  if (document.querySelector('embed[type="application/pdf"], object[type="application/pdf"]')) {
    return true;
  }
  return false;
}

function applyTruncation(
  markdown: string,
  text: string,
  maxChars?: number,
): { markdown: string; text: string; truncated: boolean } {
  if (!maxChars || maxChars <= 0) {
    return { markdown, text, truncated: false };
  }
  let truncated = false;
  let outMd = markdown;
  let outText = text;
  if (outMd.length > maxChars) {
    outMd = outMd.slice(0, maxChars);
    truncated = true;
  }
  if (outText.length > maxChars) {
    outText = outText.slice(0, maxChars);
    truncated = true;
  }
  return { markdown: outMd, text: outText, truncated };
}

async function readCurrentDocument(options: ContentReadOptions = {}): Promise<RawContentReadResult> {
  const mode: PageReadMode = options.mode ?? "auto";
  const maxChars = options.maxChars;
  const pageUrl = window.location.href;
  const domain = window.location.hostname.replace(/^www\./, "");
  const contentType = document.contentType || "text/html";
  const extractedAt = new Date().toISOString();

  if (isEmbeddedPdfDocument()) {
    return {
      ok: true,
      page: {
        url: pageUrl,
        canonicalUrl: getCanonicalUrl(),
        title: document.title.trim() || domain || "PDF Document",
        mode,
        extractedMode: "pdf",
        contentType: "application/pdf",
        isPdf: true,
        pdfBase64: null,
        pdfBytes: null,
        markdown: "",
        text: "",
        author: "",
        published: "",
        site: "",
        domain,
        description: "",
        wordCount: 0,
        truncated: false,
        extractedAt,
      },
    };
  }

  try {
    const sanitizedDoc = sanitizeDocumentForExtraction(document, window);
    const viewport = getViewportInfo();
    const selection = getSelectionInfo();
    const headings = extractHeadings(sanitizedDoc);
    const media = extractMediaInfo();
    const canonicalUrl = getCanonicalUrl();
    const fallbackTitle = document.title.trim() || domain || "Web Page";

    let title = fallbackTitle;
    let author = "";
    let published = "";
    let site = "";
    let description = "";
    let resolvedDomain = domain;
    let markdown = "";
    let text = "";
    let extractedMode: string = mode;
    let links: PageLinkInfo[] | undefined;

    if (mode === "selection") {
      markdown = selection ? selection.text : "";
      text = selection ? selection.text : "";
      extractedMode = "selection";
    } else if (mode === "viewport") {
      const vpText = extractViewportText();
      markdown = vpText;
      text = vpText;
      extractedMode = "viewport";
    } else if (mode === "links") {
      links = extractLinks(sanitizedDoc);
      const formatted = links.map((l) => `- [${l.text}](${l.href})`).join("\n");
      markdown = formatted;
      text = links.map((l) => `${l.text} — ${l.href}`).join("\n");
      extractedMode = "links";
    } else if (mode === "media") {
      extractedMode = "media";
      if (media) {
        const parts = [
          `Title: ${media.title || fallbackTitle}`,
          `Time: ${media.formattedTime} / ${formatSeconds(media.duration)} (${media.paused ? "paused" : "playing"})`,
        ];
        if (media.chapter) parts.push(`Chapter: ${media.chapter}`);
        if (media.videoId) parts.push(`Video ID: ${media.videoId}`);
        parts.push(`URL: ${media.url}`);
        markdown = parts.join("\n");
        text = markdown;
      }
    } else if (mode === "text") {
      const structured = extractStructuredText(sanitizedDoc.body || sanitizedDoc.documentElement);
      markdown = structured;
      text = structured;
      extractedMode = "text";
    } else {
      // "auto" or "article"
      let articleMarkdown = "";
      try {
        const defuddle = new Defuddle(sanitizedDoc, {
          url: pageUrl,
          markdown: true,
          separateMarkdown: true,
        });
        const parsed = await defuddle.parseAsync();
        articleMarkdown = (parsed.contentMarkdown || parsed.content || "").trim();
        title = (parsed.title || "").trim() || fallbackTitle;
        author = (parsed.author || "").trim();
        published = (parsed.published || "").trim();
        site = (parsed.site || "").trim();
        if (site && site === author) site = "";
        description = (parsed.description || "").trim();
        resolvedDomain = (parsed.domain || domain).trim().replace(/^www\./, "");
      } catch {
        articleMarkdown = "";
      }

      if (mode === "article") {
        markdown = articleMarkdown;
        text = articleMarkdown;
        extractedMode = "article";
      } else {
        const structured = extractStructuredText(sanitizedDoc.body || sanitizedDoc.documentElement);
        // Automatic fallback to structured visible text on SPAs / dashboards / localhost apps
        // where article heuristics miss the real content.
        const shouldFallbackToText =
          !articleMarkdown ||
          (articleMarkdown.length < 200 &&
            structured.length >= 120 &&
            structured.length >= articleMarkdown.length * 2);

        if (shouldFallbackToText) {
          markdown = structured;
          text = structured;
          extractedMode = "text";
        } else {
          markdown = articleMarkdown;
          text = structured || articleMarkdown;
          extractedMode = "article";
        }
      }
    }

    const bounded = applyTruncation(markdown, text, maxChars);

    return {
      ok: true,
      page: {
        url: pageUrl,
        ...(canonicalUrl ? { canonicalUrl } : {}),
        title,
        mode,
        extractedMode,
        contentType,
        isPdf: false,
        pdfBase64: null,
        pdfBytes: null,
        markdown: bounded.markdown,
        text: bounded.text,
        ...(selection ? { selection } : {}),
        viewport,
        ...(links ? { links } : {}),
        headings,
        ...(media ? { media } : {}),
        author,
        published,
        site,
        domain: resolvedDomain,
        description,
        wordCount: countWords(bounded.markdown || bounded.text),
        truncated: bounded.truncated,
        extractedAt,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    for (const injected of Array.from(document.querySelectorAll("[data-defuddle-nyt]"))) {
      injected.remove();
    }
  }
}

(
  globalThis as unknown as {
    __nixosIntegrationRead?: typeof readCurrentDocument;
  }
).__nixosIntegrationRead = readCurrentDocument;
