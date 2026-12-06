const STRIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"]);

const SENSITIVE_FIELD_RE = /(password|passwd|pwd|secret|token|ssn|cvv|cvc|card.?num|pin|otp)/i;

export interface ComputedStyleLike {
  display?: string;
  visibility?: string;
  opacity?: string;
  fontSize?: string;
}

export type HiddenClassification = "subtree" | "text-only" | false;

export function classifyHiddenStyle(style: ComputedStyleLike): HiddenClassification {
  const display = (style.display || "").trim().toLowerCase();
  if (display === "none") return "subtree";

  const visibility = (style.visibility || "").trim().toLowerCase();
  if (visibility === "hidden" || visibility === "collapse") return "subtree";

  const opacityRaw = (style.opacity || "").trim();
  if (opacityRaw !== "") {
    const opacity = Number.parseFloat(opacityRaw);
    if (!Number.isNaN(opacity) && opacity <= 0) {
      return "subtree";
    }
  }

  const fontSizeRaw = (style.fontSize || "").trim();
  if (fontSizeRaw !== "") {
    const fontSize = Number.parseFloat(fontSizeRaw);
    if (!Number.isNaN(fontSize) && fontSize <= 0) {
      return "text-only";
    }
  }

  return false;
}

export function isSensitiveInputElement(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (tag !== "INPUT" && tag !== "TEXTAREA") return false;

  if (tag === "INPUT") {
    const type = (el.getAttribute("type") || "text").trim().toLowerCase();
    if (type === "password" || type === "hidden") return true;
  }

  const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
  if (
    autocomplete.includes("password") ||
    autocomplete.includes("cc-") ||
    autocomplete.includes("one-time-code")
  ) {
    return true;
  }

  const name = el.getAttribute("name") || "";
  const id = el.getAttribute("id") || "";
  if (SENSITIVE_FIELD_RE.test(name) || SENSITIVE_FIELD_RE.test(id)) {
    return true;
  }

  return false;
}

export function isElementHiddenLive(el: Element, win: Window = window): HiddenClassification {
  const tag = el.tagName.toUpperCase();
  if (STRIP_TAGS.has(tag)) return "subtree";
  if (el.hasAttribute("hidden")) return "subtree";
  if ((el.getAttribute("aria-hidden") || "").trim().toLowerCase() === "true") return "subtree";
  if (isSensitiveInputElement(el)) return "subtree";

  try {
    const style = win.getComputedStyle(el);
    if (style) {
      return classifyHiddenStyle({
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        fontSize: style.fontSize,
      });
    }
  } catch {
    // Ignore getComputedStyle errors on detached/pseudo elements.
  }

  return false;
}

/**
 * Clones the live document and strips hidden CSS/ARIA nodes, non-content tags,
 * and sensitive form fields without mutating the live page DOM.
 */
export function sanitizeDocumentForExtraction(doc: Document, win: Window = window): Document {
  const clone = doc.cloneNode(true) as Document;
  const liveRoot = doc.documentElement;
  const cloneRoot = clone.documentElement;
  if (!liveRoot || !cloneRoot) return clone;

  const toRemove: Element[] = [];
  const textNodesToRemove: Node[] = [];

  const stack: Array<[Element, Element]> = [[liveRoot, cloneRoot]];

  while (stack.length > 0) {
    const pair = stack.pop();
    if (!pair) continue;
    const [liveEl, cloneEl] = pair;

    const tag = liveEl.tagName.toUpperCase();
    if (tag !== "HTML" && tag !== "HEAD" && tag !== "BODY") {
      const hidden = isElementHiddenLive(liveEl, win);
      if (hidden === "subtree") {
        toRemove.push(cloneEl);
        continue;
      }
      if (hidden === "text-only") {
        // Strip direct text nodes on font-size:0 containers; if leaf, remove whole element.
        if (cloneEl.children.length === 0) {
          toRemove.push(cloneEl);
          continue;
        }
        for (const child of Array.from(cloneEl.childNodes)) {
          if (child.nodeType === 3) {
            textNodesToRemove.push(child);
          }
        }
      }
    }

    // Scrub non-password input/textarea values defensively on sensitive-looking fields
    // and ensure clone DOM doesn't leak live password values.
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (isSensitiveInputElement(liveEl)) {
        toRemove.push(cloneEl);
        continue;
      }
    }

    const liveChildren = liveEl.children;
    const cloneChildren = cloneEl.children;
    const count = Math.min(liveChildren.length, cloneChildren.length);
    for (let i = count - 1; i >= 0; i -= 1) {
      const lc = liveChildren[i];
      const cc = cloneChildren[i];
      if (lc && cc) {
        stack.push([lc, cc]);
      }
    }
  }

  for (const textNode of textNodesToRemove) {
    textNode.parentNode?.removeChild(textNode);
  }
  for (const el of toRemove) {
    el.remove();
  }

  return clone;
}
