import type { ActionDescriptor, ActionRunResult, BrowserMeta, TabInfo } from "../../shared/protocol";
import { ext } from "../compat";

interface PopupStateResponse {
  ok: boolean;
  connected: boolean;
  error?: string;
  meta: BrowserMeta;
  activeTab: TabInfo | null;
  actions: ActionDescriptor[];
}

interface ActionInvokeResponse {
  ok: boolean;
  error?: string;
  result?: ActionRunResult;
}

const dotEl = document.getElementById("status-dot")!;
const badgeEl = document.getElementById("browser-badge")!;
const tabTitleEl = document.getElementById("tab-title")!;
const tabDomainEl = document.getElementById("tab-domain")!;
const actionsListEl = document.getElementById("actions-list")!;
const feedbackEl = document.getElementById("feedback")!;
const reconnectBtn = document.getElementById("reconnect-btn") as HTMLButtonElement;

function setFeedback(message: string, kind: "neutral" | "ok" | "err" = "neutral"): void {
  feedbackEl.textContent = message;
  feedbackEl.className = kind === "neutral" ? "feedback" : `feedback ${kind}`;
}

function sendBackgroundMessage<T>(payload: unknown): Promise<T> {
  return ext.runtime.sendMessage(payload) as Promise<T>;
}

async function runAction(action: ActionDescriptor, button: HTMLButtonElement): Promise<void> {
  const buttons = Array.from(actionsListEl.querySelectorAll<HTMLButtonElement>("button.action-btn"));
  for (const b of buttons) b.disabled = true;
  setFeedback(`Running ${action.label}...`, "neutral");

  try {
    const res = await sendBackgroundMessage<ActionInvokeResponse>({
      kind: "popup.runAction",
      actionId: action.id,
      inputKind: action.input,
    });
    if (res.ok) {
      setFeedback(res.result?.message || "Done.", "ok");
    } else {
      setFeedback(res.error || res.result?.message || "Action failed.", "err");
    }
  } catch (err) {
    setFeedback(err instanceof Error ? err.message : String(err), "err");
  } finally {
    for (const b of buttons) b.disabled = false;
    button.focus();
  }
}

async function refresh(): Promise<void> {
  setFeedback("");
  try {
    const state = await sendBackgroundMessage<PopupStateResponse>({ kind: "popup.state" });
    badgeEl.textContent = state.meta?.browserName || state.meta?.browser || "Browser";
    dotEl.className = state.connected ? "dot ok" : "dot err";
    reconnectBtn.hidden = state.connected;

    if (state.activeTab) {
      tabTitleEl.textContent = state.activeTab.title || state.activeTab.url || "Untitled tab";
      try {
        tabDomainEl.textContent = state.activeTab.isHttp
          ? new URL(state.activeTab.url).hostname.replace(/^www\./, "")
          : state.activeTab.url;
      } catch {
        tabDomainEl.textContent = state.activeTab.url;
      }
    } else {
      tabTitleEl.textContent = "No active webpage";
      tabDomainEl.textContent = "";
    }

    actionsListEl.replaceChildren();
    if (!state.connected) {
      const msg = document.createElement("div");
      msg.className = "empty";
      msg.textContent = state.error
        ? `Bridge disconnected: ${state.error}`
        : "Native host bridge disconnected.";
      actionsListEl.appendChild(msg);
      return;
    }

    const visibleActions = state.actions.filter((action) => action.showInPopup !== false);
    if (visibleActions.length === 0) {
      const msg = document.createElement("div");
      msg.className = "empty";
      msg.textContent = "Bridge connected. No popup actions configured.";
      actionsListEl.appendChild(msg);
      return;
    }

    for (const action of visibleActions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "action-btn";
      if (action.input === "extracted-article" && !state.activeTab?.isHttp) {
        btn.disabled = true;
      }

      const label = document.createElement("span");
      label.className = "action-label";
      label.textContent = action.label;
      btn.appendChild(label);

      if (action.description) {
        const desc = document.createElement("span");
        desc.className = "action-desc";
        desc.textContent = action.description;
        btn.appendChild(desc);
      }

      btn.addEventListener("click", () => {
        void runAction(action, btn);
      });
      actionsListEl.appendChild(btn);
    }
  } catch (err) {
    dotEl.className = "dot err";
    reconnectBtn.hidden = false;
    setFeedback(err instanceof Error ? err.message : String(err), "err");
  }
}

reconnectBtn.addEventListener("click", () => {
  void sendBackgroundMessage({ kind: "popup.reconnect" }).then(() => refresh());
});

void refresh();
