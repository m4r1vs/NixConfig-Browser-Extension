import {
  DEFAULT_EXTRACT_URL_SETTLE_MS,
  DEFAULT_EXTRACT_URL_TIMEOUT_MS,
} from "../shared/constants";
import type { ExtractedArticle, TabInfo } from "../shared/protocol";
import { BridgeClientError, callActiveBrowser, discoverBrowsers } from "./client";

interface ParsedArgs {
  command: string;
  positional: string[];
  json: boolean;
  browser?: string;
  tabId?: number;
  timeoutMs?: number;
  settleMs?: number;
}

function printHelp(): void {
  console.log(`Usage: nixos-browser-ctl <command> [options]

Commands:
  status                         List connected browsers and bridge status
  active-tab                     Inspect the active tab of the focused/latest browser
  list-tabs                      List open tabs across windows
  extract [--tab-id <id>]        Extract active (or specified) tab via Defuddle
  extract-url <url>              Open URL in a background tab, extract via Defuddle, close tab

Options:
  --browser <name>               Target a specific browser (zen, firefox, helium, chromium)
  --timeout <ms>                 Timeout in ms for extract-url (default: ${DEFAULT_EXTRACT_URL_TIMEOUT_MS})
  --settle <ms>                  Post-load settle delay in ms for extract-url (default: ${DEFAULT_EXTRACT_URL_SETTLE_MS})
  --json                         Emit structured JSON
  -h, --help                     Show help`);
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

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help") {
      printHelp();
      process.exit(0);
    } else if (token === "--json") {
      json = true;
    } else if (token === "--browser" && i + 1 < args.length) {
      browser = args[++i];
    } else if (token === "--tab-id" && i + 1 < args.length) {
      tabId = Number(args[++i]);
    } else if (token === "--timeout" && i + 1 < args.length) {
      timeoutMs = Number(args[++i]);
    } else if (token === "--settle" && i + 1 < args.length) {
      settleMs = Number(args[++i]);
    } else if (!command && !token.startsWith("-")) {
      command = token;
    } else {
      positional.push(token);
    }
  }

  return { command, positional, json, browser, tabId, timeoutMs, settleMs };
}

function emit(payload: unknown, humanText: string, asJson: boolean): void {
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (humanText) {
    console.log(humanText);
  }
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
              .map(
                (b) =>
                  `${b.browserName} (${b.browser}, pid=${b.pid}) focused=${b.focused ? "yes" : "no"} features=[${b.features.join(",")}]`,
              )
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
      const { target, result } = await callActiveBrowser("tabs.list", {}, { browser: parsed.browser });
      const tabs = (result as { tabs?: TabInfo[] })?.tabs ?? [];
      const payload = {
        ok: true,
        browser: target.browser,
        browserName: target.browserName,
        count: tabs.length,
        tabs,
      };
      const human = tabs
        .map((t) => `${t.active ? "*" : " "} [${t.id}] ${t.title || "(untitled)"} — ${t.url}`)
        .join("\n");
      emit(payload, human, parsed.json);
      process.exit(0);
    }

    if (parsed.command === "extract") {
      const method = typeof parsed.tabId === "number" ? "page.extractTab" : "page.extractActive";
      const params = typeof parsed.tabId === "number" ? { tabId: parsed.tabId } : {};
      const { target, result } = await callActiveBrowser(method, params, {
        browser: parsed.browser,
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
