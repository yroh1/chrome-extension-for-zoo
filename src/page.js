// Reads what's on the current tab: visible text, selection, metadata, DOM, screenshot.

const MAX_PAGE_CHARS = 150000;

export async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

export function canInspect(url = "") {
  return /^(https?|file):/.test(url) && !url.startsWith("https://chromewebstore.google.com");
}

export async function pageSnapshot(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const meta = (n) => document.querySelector(`meta[name="${n}"],meta[property="${n}"]`)?.content ?? "";
      return {
        title: document.title,
        url: location.href,
        description: meta("description") || meta("og:description"),
        selection: String(getSelection() ?? ""),
        text: document.body?.innerText ?? "",
        lang: document.documentElement.lang,
      };
    },
  });
  if (result.text.length > MAX_PAGE_CHARS) {
    result.text = result.text.slice(0, MAX_PAGE_CHARS) + `\n…[page text truncated at ${MAX_PAGE_CHARS} of ${result.text.length} chars; use query_dom for specific parts]`;
  }
  return result;
}

export function snapshotText(s) {
  return [
    `## Current page`,
    `Title: ${s.title}`,
    `URL: ${s.url}`,
    s.description ? `Description: ${s.description}` : "",
    s.selection ? `\n### User's selected text\n${s.selection}` : "",
    `\n### Visible page text\n${s.text || "(empty)"}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function queryDom(tabId, selector, maxChars = 20000) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [selector, maxChars],
    func: (sel, max) => {
      let nodes;
      try {
        nodes = [...document.querySelectorAll(sel)];
      } catch (e) {
        return `Invalid selector: ${e.message}`;
      }
      if (!nodes.length) return `No elements match ${sel}`;
      let out = `${nodes.length} element(s) match ${sel}\n`;
      for (const [i, n] of nodes.slice(0, 20).entries()) {
        out += `\n--- [${i}] ---\n${n.outerHTML}`;
        if (out.length > max) return out.slice(0, max) + "\n…[truncated]";
      }
      return out;
    },
  });
  return result;
}

export async function screenshot(windowId) {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: "jpeg", quality: 80 });
  return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: dataUrl.split(",")[1] } };
}
