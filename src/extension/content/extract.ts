import Defuddle from "defuddle/full";

function normalizeLang(raw: string | undefined): string {
  const code = (raw ?? "").trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return /^[a-z]{2}$/.test(code) ? code : "en";
}

async function extractCurrentDocument() {
  const pageUrl = window.location.href;
  const domain = window.location.hostname.replace(/^www\./, "");

  try {
    const defuddle = new Defuddle(document, {
      url: pageUrl,
      markdown: true,
      separateMarkdown: true,
    });
    const parsed = await defuddle.parseAsync();

    const markdown = (parsed.contentMarkdown || parsed.content || "").trim();
    if (!markdown) {
      return {
        ok: false,
        error: `Defuddle extracted empty content for ${pageUrl}.`,
      };
    }

    let site = (parsed.site || "").trim();
    const author = (parsed.author || "").trim();
    if (site && site === author) {
      site = "";
    }

    let title = (parsed.title || "").trim();
    if (!title) {
      const headingMatch = markdown.match(/^#\s+(.+)$/m);
      title = headingMatch?.[1]?.trim() || document.title.trim() || domain || "Web Article";
    }

    const lang = normalizeLang(
      parsed.language || document.documentElement.lang || "",
    );

    return {
      ok: true,
      article: {
        url: pageUrl,
        title,
        markdown,
        author,
        published: (parsed.published || "").trim(),
        site,
        domain: (parsed.domain || domain).trim().replace(/^www\./, ""),
        description: (parsed.description || "").trim(),
        image: (parsed.image || "").trim(),
        lang,
        wordCount: typeof parsed.wordCount === "number" ? parsed.wordCount : 0,
        extractedAt: new Date().toISOString(),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    // NytimesExtractor appends a temporary [data-defuddle-nyt] container to document.body;
    // remove it so extracting never leaves visual artifacts on the live tab.
    for (const injected of Array.from(document.querySelectorAll("[data-defuddle-nyt]"))) {
      injected.remove();
    }
  }
}

// Register on the isolated content-script global so background can invoke it via
// `scripting.executeScript({ func })` and receive the awaited Promise reliably across
// Firefox and Chromium MV3 regardless of bundler IIFE wrapping.
(
  globalThis as unknown as {
    __nixosIntegrationExtract?: typeof extractCurrentDocument;
  }
).__nixosIntegrationExtract = extractCurrentDocument;
