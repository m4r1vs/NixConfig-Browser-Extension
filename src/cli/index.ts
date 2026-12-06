import { writeFileSync } from "node:fs";
import {
  DEFAULT_EXTRACT_URL_SETTLE_MS,
  DEFAULT_EXTRACT_URL_TIMEOUT_MS,
} from "../shared/constants";
import type {
  DiagnosticErrorEntry,
  ExtractedArticle,
  HistoryEntry,
  PageReadResult,
  PinnedTabInfo,
  ScreenshotResult,
  TabInfo,
  TabSearchMatch,
} from "../shared/protocol";
import {
  BridgeClientError,
  callActiveBrowser,
  callAllBrowsers,
  discoverBrowsers,
  parseTabRef,
} from "./client";

interface ParsedArgs {
  command: string;
  positional: string[];
  json: boolean;
  browser?: string;
  tabId?: number;
  timeoutMs?: number;
  settleMs?: number;
  mode?: string;
  visible: boolean;
  reloadDiscarded: boolean;
  inContent: boolean;
  clear: boolean;
  space?: string;
  container?: string;
  limit?: number;
  maxChars?: number;
  kind?: string;
  sinceMs?: number;
  outPath?: string;
}

function printHelp(): void {
  console.log(`Usage: nixos-browser-ctl <command> [options]

Commands:
  status                              List connected browsers and bridge status
  active-tab                          Inspect the active tab of the focused/latest browser
  list-tabs [--space <n>] [--visible] List open tabs across all connected browsers
  list-pinned-tabs [--space <n>]      List pinned & essential tabs across all Zen Spaces (with custom labels)
  focus-tab <ref>                     Focus a tab (switching Zen Space and restoring if unloaded)
  search-tabs <query> [--in-content]  Search open tabs by title/URL (and optionally page content)
  read [<ref>] [--mode <m>] [--visible] Read active, visible, or referenced tab (<browser>:<id>)
  read-tabs <ref>... [--mode <m>]     Read multiple tabs in parallel
  read-url <url> [--container <name>] Open URL in background tab, read, and close
  screenshot [<ref>] [--out <file>]   Capture PNG screenshot of active or referenced tab
  history <query> [--limit <n>]       Search browser history across connected browsers
  errors [<ref>] [--kind <k>] [--clear] Inspect or clear localhost console/network errors
  extract [--tab-id <id>]             Extract active (or specified) tab via Defuddle
  extract-url <url>                   Open URL in a background tab, extract via Defuddle, close tab

Options:
  --browser <name>                    Target a specific browser (zen, firefox, helium, chromium)
  --tab-id <id>                       Explicit numeric tab ID
  --mode <mode>                       Read mode: auto|article|text|viewport|selection|links|media
  --visible                           List/read all co-visible panes (Zen Split View)
  --reload-discarded                  Reload sleeping/discarded tabs before reading
  --in-content                        Also grep visible page text in search-tabs
  --space <name>                      Filter tabs/search by Zen Space (container) name
  --container <name>                  Container/Space name for read-url
  --max-chars <n>                     Truncate read output to N characters
  --kind <all|console|network>        Error kind filter for errors command
  --since <ms>                        Epoch timestamp filter for history/errors
  --limit <n>                         Max results for search-tabs/history/errors
  --clear                             Clear localhost diagnostics instead of listing
  --out <path>                        Write screenshot PNG bytes to file path
  --timeout <ms>                      Timeout in ms for extract-url/read-url (default: ${DEFAULT_EXTRACT_URL_TIMEOUT_MS})
  --settle <ms>                       Post-load settle delay in ms (default: ${DEFAULT_EXTRACT_URL_SETTLE_MS})
  --json                              Emit structured JSON
  -h, --help                          Show help`);
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  let command = "";
  const positional: string[] = [];
  let json = false;
  let browser: string | undefined;
  let tabId: number | undefined;
  let timeoutMs: number | undefined;
  let settleMs: number | undefined;
  let mode: string | undefined;
  let visible = false;
  let reloadDiscarded = false;
  let inContent = false;
  let clear = false;
  let space: string | undefined;
  let container: string | undefined;
  let limit: number | undefined;
  let maxChars: number | undefined;
  let kind: string | undefined;
  let sinceMs: number | undefined;
  let outPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      printHelp();
      process.exit(0);
    } else if (token === "--json") {
      json = true;
    } else if (token === "--visible") {
      visible = true;
    } else if (token === "--reload-discarded") {
      reloadDiscarded = true;
    } else if (token === "--in-content") {
      inContent = true;
    } else if (token === "--clear") {
      clear = true;
    } else if (token === "--browser" && i + 1 < args.length) {
      browser = args[++i];
    } else if (token === "--tab-id" && i + 1 < args.length) {
      tabId = Number(args[++i]);
    } else if (token === "--timeout" && i + 1 < args.length) {
      timeoutMs = Number(args[++i]);
    } else if (token === "--settle" && i + 1 < args.length) {
      settleMs = Number(args[++i]);
    } else if (token === "--mode" && i + 1 < args.length) {
      mode = args[++i];
    } else if (token === "--space" && i + 1 < args.length) {
      space = args[++i];
    } else if (token === "--container" && i + 1 < args.length) {
      container = args[++i];
    } else if (token === "--limit" && i + 1 < args.length) {
      limit = Number(args[++i]);
    } else if (token === "--max-chars" && i + 1 < args.length) {
      maxChars = Number(args[++i]);
    } else if (token === "--kind" && i + 1 < args.length) {
      kind = args[++i];
    } else if (token === "--since" && i + 1 < args.length) {
      sinceMs = Number(args[++i]);
    } else if (token === "--out" && i + 1 < args.length) {
      outPath = args[++i];
    } else if (!command && !token.startsWith("-")) {
      command = token;
    } else {
      positional.push(token);
    }
  }

  return {
    command,
    positional,
    json,
    browser,
    tabId,
    timeoutMs,
    settleMs,
    mode,
    visible,
    reloadDiscarded,
    inContent,
    clear,
    space,
    container,
    limit,
    maxChars,
    kind,
    sinceMs,
    outPath,
  };
}

function emit(payload: unknown, humanText: string, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (humanText) {
    console.log(humanText);
  }
}

function resolveRefTarget(
  rawRef: string | undefined,
  explicitBrowser: string | undefined,
  explicitTabId: number | undefined,
): { browser?: string; tabId?: number } {
  if (rawRef) {
    const parsed = parseTabRef(rawRef);
    if (!parsed) {
      throw new BridgeClientError(
        "INVALID_ARGS",
        `Invalid tab reference '${rawRef}'. Expected <tabId> or <browser>:<tabId>.`,
      );
    }
    return {
      browser: parsed.browser ?? explicitBrowser,
      tabId: parsed.tabId,
    };
  }
  return {
    browser: explicitBrowser,
    tabId: explicitTabId,
  };
}

function formatTabLine(tab: TabInfo): string {
  const ref = `${tab.browser}:${tab.id}`;
  const marker = tab.active ? "*" : tab.visible ? "+" : " ";
  const flags: string[] = [];
  if (tab.containerName) flags.push(tab.containerName);
  if (tab.discarded) flags.push("discarded");
  if (tab.audible) flags.push("audible");
  const flagStr = flags.length > 0 ? ` (${flags.join(", ")})` : "";
  return `${marker} [${ref}]${flagStr} ${tab.title || "(untitled)"} — ${tab.url}`;
}

function formatPinnedTabLine(tab: PinnedTabInfo): string {
  const ref = `${tab.browser}:${tab.id}`;
  const marker = tab.active ? "*" : tab.discarded ? "○" : " ";
  const meta: string[] = [];
  if (tab.spaceName) meta.push(tab.spaceName);
  if (tab.folderPath) meta.push(tab.folderPath);
  const metaStr = meta.length > 0 ? ` (${meta.join(" › ")})` : "";
  return `${marker} [${ref}]${metaStr} ${tab.label} — ${tab.url}`;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv);
  if (!parsed.command) {
    printHelp();
    process.exit(2);
  }

  try {
    if (parsed.command === "status") {
      const instances = await discoverBrowsers();
      const payload = {
        ok: instances.length > 0,
        connected: instances.length > 0,
        count: instances.length,
        browsers: instances,
      };
      const human =
        instances.length === 0
          ? "No browser connected."
          : instances
              .map((b) => {
                const pidInfo = b.browserPid
                  ? `pid=${b.pid}, browserPid=${b.browserPid}`
                  : `pid=${b.pid}`;
                return `${b.browserName} (${b.browser}, ${pidInfo}) focused=${b.focused ? "yes" : "no"} features=[${b.features.join(",")}]`;
              })
              .join("\n");
      emit(payload, human, parsed.json);
      process.exit(instances.length > 0 ? 0 : 1);
    }

    if (parsed.command === "active-tab") {
      const { target, result } = await callActiveBrowser("tabs.active", {}, { browser: parsed.browser });
      const tab = (result as { tab?: TabInfo | null })?.tab ?? null;
      const found = Boolean(tab && tab.isHttp);
      const payload = {
        ok: true,
        found,
        browser: target.browser,
        browserName: target.browserName,
        tab,
        url: tab?.url ?? "",
        title: tab?.title ?? "",
        is_http: tab?.isHttp ?? false,
      };
      emit(payload, found && tab ? tab.url : "", parsed.json);
      process.exit(found ? 0 : 1);
    }

    if (parsed.command === "list-tabs") {
      const method = parsed.visible ? "tabs.visible" : "tabs.list";
      const outcomes = await callAllBrowsers(method, {}, { browser: parsed.browser });
      const spaceFilter = parsed.space?.trim().toLowerCase();
      const allTabs: TabInfo[] = [];

      for (const outcome of outcomes) {
        if (!outcome.ok) continue;
        const tabs = (outcome.result as { tabs?: TabInfo[] })?.tabs ?? [];
        for (const tab of tabs) {
          if (spaceFilter && (tab.containerName || "").toLowerCase() !== spaceFilter) {
            continue;
          }
          allTabs.push(tab);
        }
      }

      const firstTarget = outcomes[0]?.target;
      const payload = {
        ok: true,
        ...(outcomes.length === 1 && firstTarget
          ? { browser: firstTarget.browser, browserName: firstTarget.browserName }
          : {}),
        browsers: outcomes.map((o) => ({
          browser: o.target.browser,
          browserName: o.target.browserName,
          ok: o.ok,
        })),
        count: allTabs.length,
        tabs: allTabs,
      };
      const human = allTabs.map(formatTabLine).join("\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "list-pinned-tabs") {
      const outcomes = await callAllBrowsers("tabs.listPinned", {}, { browser: parsed.browser });
      const spaceFilter = parsed.space?.trim().toLowerCase();
      const allTabs: PinnedTabInfo[] = [];

      for (const outcome of outcomes) {
        if (!outcome.ok) continue;
        const tabs = (outcome.result as { tabs?: PinnedTabInfo[] })?.tabs ?? [];
        for (const tab of tabs) {
          if (spaceFilter && !(tab.spaceName || "").toLowerCase().includes(spaceFilter)) {
            continue;
          }
          allTabs.push(tab);
        }
      }

      const firstTarget = outcomes[0]?.target;
      const payload = {
        ok: true,
        ...(outcomes.length === 1 && firstTarget
          ? { browser: firstTarget.browser, browserName: firstTarget.browserName }
          : {}),
        browsers: outcomes.map((o) => ({
          browser: o.target.browser,
          browserName: o.target.browserName,
          ok: o.ok,
        })),
        count: allTabs.length,
        tabs: allTabs,
      };
      const human = allTabs.map(formatPinnedTabLine).join("\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "focus-tab") {
      const refTarget = resolveRefTarget(parsed.positional[0], parsed.browser, parsed.tabId);
      if (typeof refTarget.tabId !== "number") {
        throw new BridgeClientError(
          "INVALID_ARGS",
          "Usage: nixos-browser-ctl focus-tab <tabId|browser:tabId>",
        );
      }
      const { target } = await callActiveBrowser(
        "tabs.focus",
        { tabId: refTarget.tabId },
        { browser: refTarget.browser },
      );
      emit(
        { ok: true, browser: target.browser, browserName: target.browserName, tabId: refTarget.tabId },
        `Focused [${target.browser}:${refTarget.tabId}]`,
        parsed.json,
      );
      process.exit(0);
    }

    if (parsed.command === "search-tabs") {
      const query = parsed.positional.join(" ").trim();
      if (!query) {
        throw new BridgeClientError(
          "INVALID_ARGS",
          "Usage: nixos-browser-ctl search-tabs <query> [--in-content] [--space <name>]",
        );
      }
      const outcomes = await callAllBrowsers(
        "page.searchTabs",
        {
          query,
          inContent: parsed.inContent,
          ...(parsed.space ? { space: parsed.space } : {}),
          ...(parsed.limit ? { limit: parsed.limit } : {}),
        },
        { browser: parsed.browser, timeoutMs: 45_000 },
      );

      const matches: TabSearchMatch[] = [];
      let skippedDiscarded = 0;
      for (const outcome of outcomes) {
        if (!outcome.ok) continue;
        const data = outcome.result as {
          matches?: TabSearchMatch[];
          skippedDiscarded?: number;
        };
        if (Array.isArray(data?.matches)) {
          matches.push(...data.matches);
        }
        if (typeof data?.skippedDiscarded === "number") {
          skippedDiscarded += data.skippedDiscarded;
        }
      }

      const bounded = parsed.limit ? matches.slice(0, parsed.limit) : matches;
      const payload = {
        ok: true,
        query,
        count: bounded.length,
        skippedDiscarded,
        matches: bounded,
      };
      const human = bounded
        .map((m) => {
          const line = `${formatTabLine(m.tab)} [${m.matchedIn.join(",")}]`;
          return m.snippet ? `${line}\n    ${m.snippet}` : line;
        })
        .join("\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "read") {
      const refTarget = resolveRefTarget(parsed.positional[0], parsed.browser, parsed.tabId);
      const isSpecificTab = typeof refTarget.tabId === "number";
      const method = isSpecificTab ? "page.readTab" : "page.readActive";
      const params: Record<string, unknown> = {
        ...(isSpecificTab ? { tabId: refTarget.tabId } : {}),
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        ...(!isSpecificTab && parsed.visible ? { visible: true } : {}),
        ...(parsed.reloadDiscarded ? { reloadIfDiscarded: true } : {}),
        ...(parsed.maxChars ? { maxChars: parsed.maxChars } : {}),
      };
      const { target, result } = await callActiveBrowser(method, params, {
        browser: refTarget.browser,
        timeoutMs: 45_000,
      });

      if (!isSpecificTab && parsed.visible) {
        const pages = (result as { pages: PageReadResult[] }).pages ?? [];
        const payload = {
          ok: true,
          browser: target.browser,
          browserName: target.browserName,
          count: pages.length,
          pages,
        };
        const human = pages
          .map((p) => `=== [${p.browser}:${p.tabId}] ${p.title} (${p.url}) ===\n${p.markdown || p.text}`)
          .join("\n\n");
        emit(payload, human, parsed.json);
        process.exit(0);
      }

      const page = (result as { page: PageReadResult }).page;
      const payload = {
        ok: true,
        browser: target.browser,
        browserName: target.browserName,
        page,
      };
      const human = page.isPdf
        ? `[PDF] ${page.title} (${page.url}) bytes=${page.pdfBytes ?? "unavailable"}`
        : page.markdown || page.text;
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "read-tabs") {
      if (parsed.positional.length === 0) {
        throw new BridgeClientError(
          "INVALID_ARGS",
          "Usage: nixos-browser-ctl read-tabs <ref>... [--mode <mode>]",
        );
      }

      const grouped = new Map<string, number[]>();
      for (const rawRef of parsed.positional) {
        const ref = parseTabRef(rawRef);
        if (!ref) {
          throw new BridgeClientError("INVALID_ARGS", `Invalid tab reference: ${rawRef}`);
        }
        const key = ref.browser ?? parsed.browser ?? "";
        const list = grouped.get(key) ?? [];
        list.push(ref.tabId);
        grouped.set(key, list);
      }

      const allResults: Array<{
        browser: string;
        tabId: number;
        ok: boolean;
        page?: PageReadResult;
        error?: { code: string; message: string };
      }> = [];

      for (const [browserKey, tabIds] of grouped.entries()) {
        const { target, result } = await callActiveBrowser(
          "page.readTabs",
          {
            tabIds,
            ...(parsed.mode ? { mode: parsed.mode } : {}),
            ...(parsed.reloadDiscarded ? { reloadIfDiscarded: true } : {}),
            ...(parsed.maxChars ? { maxCharsPerTab: parsed.maxChars } : {}),
          },
          { browser: browserKey || undefined, timeoutMs: 60_000 },
        );
        const batch = (result as {
          results: Array<{
            tabId: number;
            ok: boolean;
            page?: PageReadResult;
            error?: { code: string; message: string };
          }>;
        }).results;
        for (const item of batch ?? []) {
          allResults.push({ browser: target.browser, ...item });
        }
      }

      const payload = { ok: true, count: allResults.length, results: allResults };
      const human = allResults
        .map((r) =>
          r.ok && r.page
            ? `=== [${r.browser}:${r.tabId}] ${r.page.title} (${r.page.url}) ===\n${r.page.markdown || r.page.text}`
            : `=== [${r.browser}:${r.tabId}] ERROR ${r.error?.code}: ${r.error?.message} ===`,
        )
        .join("\n\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "read-url") {
      const url = parsed.positional[0]?.trim();
      if (!url) {
        throw new BridgeClientError(
          "INVALID_ARGS",
          "Usage: nixos-browser-ctl read-url <url> [--container <name>] [--mode <mode>]",
        );
      }
      const timeoutMs = parsed.timeoutMs ?? DEFAULT_EXTRACT_URL_TIMEOUT_MS;
      const settleMs = parsed.settleMs ?? DEFAULT_EXTRACT_URL_SETTLE_MS;
      const { target, result } = await callActiveBrowser(
        "page.readUrl",
        {
          url,
          timeoutMs,
          settleMs,
          ...(parsed.mode ? { mode: parsed.mode } : {}),
          ...(parsed.container ? { container: parsed.container } : {}),
          ...(parsed.maxChars ? { maxChars: parsed.maxChars } : {}),
        },
        { browser: parsed.browser, timeoutMs: timeoutMs + settleMs + 10_000 },
      );
      const page = (result as { page: PageReadResult }).page;
      const payload = {
        ok: true,
        browser: target.browser,
        browserName: target.browserName,
        page,
      };
      emit(payload, page.markdown || page.text, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "screenshot") {
      const refTarget = resolveRefTarget(parsed.positional[0], parsed.browser, parsed.tabId);
      const params: Record<string, unknown> =
        typeof refTarget.tabId === "number" ? { tabId: refTarget.tabId } : {};
      const { target, result } = await callActiveBrowser("page.screenshot", params, {
        browser: refTarget.browser,
        timeoutMs: 30_000,
      });
      const shot = result as ScreenshotResult;
      if (parsed.outPath) {
        writeFileSync(parsed.outPath, Buffer.from(shot.dataBase64, "base64"));
      }
      const payload = {
        ok: true,
        ...shot,
        browserName: target.browserName,
        ...(parsed.outPath ? { outPath: parsed.outPath } : {}),
      };
      const human = parsed.outPath
        ? `Saved screenshot of [${shot.browser}:${shot.tabId}] to ${parsed.outPath}`
        : `Captured PNG screenshot of [${shot.browser}:${shot.tabId}] (${shot.dataBase64.length} base64 chars)`;
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "history") {
      const text = parsed.positional.join(" ").trim();
      const outcomes = await callAllBrowsers(
        "history.search",
        {
          text,
          ...(parsed.sinceMs !== undefined ? { startTime: parsed.sinceMs } : {}),
          ...(parsed.limit !== undefined ? { maxResults: parsed.limit } : {}),
        },
        { browser: parsed.browser },
      );
      const entries: HistoryEntry[] = [];
      for (const outcome of outcomes) {
        if (!outcome.ok) continue;
        const list = (outcome.result as { entries?: HistoryEntry[] })?.entries ?? [];
        entries.push(...list);
      }
      entries.sort((a, b) => b.lastVisitTime - a.lastVisitTime);
      const bounded = parsed.limit ? entries.slice(0, parsed.limit) : entries;
      const payload = { ok: true, count: bounded.length, entries: bounded };
      const human = bounded
        .map(
          (e) =>
            `[${e.browser}] ${new Date(e.lastVisitTime).toISOString()} ${e.title || "(untitled)"} — ${e.url}`,
        )
        .join("\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "errors") {
      const refTarget = resolveRefTarget(parsed.positional[0], parsed.browser, parsed.tabId);
      if (parsed.clear) {
        if (typeof refTarget.tabId === "number" || refTarget.browser) {
          const { target, result } = await callActiveBrowser(
            "diagnostics.clear",
            typeof refTarget.tabId === "number" ? { tabId: refTarget.tabId } : {},
            { browser: refTarget.browser },
          );
          const cleared = (result as { cleared?: number })?.cleared ?? 0;
          emit(
            { ok: true, browser: target.browser, cleared },
            `Cleared ${cleared} diagnostic entries from ${target.browser}.`,
            parsed.json,
          );
          process.exit(0);
        }
        const outcomes = await callAllBrowsers("diagnostics.clear", {});
        let total = 0;
        for (const o of outcomes) {
          if (o.ok) total += (o.result as { cleared?: number })?.cleared ?? 0;
        }
        emit({ ok: true, cleared: total }, `Cleared ${total} diagnostic entries.`, parsed.json);
        process.exit(0);
      }

      const params: Record<string, unknown> = {
        ...(typeof refTarget.tabId === "number" ? { tabId: refTarget.tabId } : {}),
        ...(parsed.kind ? { kind: parsed.kind } : {}),
        ...(parsed.sinceMs !== undefined ? { sinceMs: parsed.sinceMs } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      };

      const entries: DiagnosticErrorEntry[] = [];
      if (typeof refTarget.tabId === "number" || refTarget.browser) {
        const { result } = await callActiveBrowser("diagnostics.errors", params, {
          browser: refTarget.browser,
        });
        entries.push(...((result as { entries?: DiagnosticErrorEntry[] })?.entries ?? []));
      } else {
        const outcomes = await callAllBrowsers("diagnostics.errors", params);
        for (const o of outcomes) {
          if (o.ok) {
            entries.push(...((o.result as { entries?: DiagnosticErrorEntry[] })?.entries ?? []));
          }
        }
      }

      entries.sort((a, b) => a.timestamp - b.timestamp);
      const bounded = parsed.limit ? entries.slice(-parsed.limit) : entries;
      const payload = { ok: true, count: bounded.length, entries: bounded };
      const human =
        bounded.length === 0
          ? "No localhost errors recorded."
          : bounded
              .map(
                (e) =>
                  `[${e.browser}:${e.tabId}] [${e.kind}/${e.level}] ${new Date(e.timestamp).toISOString()} ${e.message}`,
              )
              .join("\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "extract") {
      const refTarget = resolveRefTarget(parsed.positional[0], parsed.browser, parsed.tabId);
      const method = typeof refTarget.tabId === "number" ? "page.extractTab" : "page.extractActive";
      const params = typeof refTarget.tabId === "number" ? { tabId: refTarget.tabId } : {};
      const { target, result } = await callActiveBrowser(method, params, {
        browser: refTarget.browser,
        timeoutMs: 45_000,
      });
      const article = (result as { article: ExtractedArticle }).article;
      const payload = {
        ok: true,
        browser: target.browser,
        browserName: target.browserName,
        article,
      };
      emit(payload, article.markdown, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "extract-url") {
      const url = parsed.positional[0]?.trim();
      if (!url) {
        throw new BridgeClientError("INVALID_ARGS", "Usage: nixos-browser-ctl extract-url <url>");
      }
      const timeoutMs = parsed.timeoutMs ?? DEFAULT_EXTRACT_URL_TIMEOUT_MS;
      const settleMs = parsed.settleMs ?? DEFAULT_EXTRACT_URL_SETTLE_MS;
      const { target, result } = await callActiveBrowser(
        "page.extractUrl",
        { url, timeoutMs, settleMs },
        { browser: parsed.browser, timeoutMs: timeoutMs + settleMs + 10_000 },
      );
      const article = (result as { article: ExtractedArticle }).article;
      const payload = {
        ok: true,
        browser: target.browser,
        browserName: target.browserName,
        article,
      };
      emit(payload, article.markdown, parsed.json);
      process.exit(0);
    }

    throw new BridgeClientError("UNKNOWN_COMMAND", `Unknown command: ${parsed.command}`);
  } catch (err) {
    const code = err instanceof BridgeClientError ? err.code : "ERROR";
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      console.log(JSON.stringify({ ok: false, code, error: message }, null, 2));
    } else {
      console.error(`nixos-browser-ctl: ${message}`);
    }
    process.exit(1);
  }
}

void main();
