// Captures what the F12 DevTools Console and Network panels show, for any tab.
// Full mode (default) uses the Chrome DevTools Protocol (chrome.debugger), which
// makes Chrome show a "Browser Copilot started debugging this browser" bar while
// attached; light mode records from inside the page with no browser bar.

const MAX_REQUESTS = 500;
const MAX_CONSOLE = 500;
const MAX_BODY_CHARS = 20000;
const BODY_TYPES = new Set(["XHR", "Fetch", "Document", "Script", "Stylesheet", "Other", "EventSource"]);
const SENSITIVE_HEADERS = /^(authorization|cookie|set-cookie|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

const tabs = new Map(); // tabId -> { requests: Map, order: [], console: [], attached }
const listeners = new Set();

// Two capture modes:
//  "full":  the Chrome DevTools Protocol via chrome.debugger: every request with
//           real headers and bodies, browser-level errors (CORS, CSP). Default.
//           Chrome shows a "started debugging this browser" bar while attached.
//  "light": a small script inside each page records console + fetch/XHR (no
//           debugger, so no bar), for when the bar is unwanted.
let mode = "full";
const lightTabs = new Set();
const LIGHT_ID = "bc-light-capture";

export async function setMode(next) {
  if (next === mode) return;
  for (const id of [...tabs.keys()].filter((id) => tabs.get(id).attached)) await detach(id);
  for (const id of [...lightTabs]) await detach(id);
  mode = next;
}
export const getMode = () => mode;

async function registerLight() {
  const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [LIGHT_ID] });
  if (existing.length) return;
  await chrome.scripting.registerContentScripts([
    { id: LIGHT_ID, js: ["capture-main.js"], matches: ["<all_urls>"], runAt: "document_start", world: "MAIN", allFrames: false, persistAcrossSessions: false },
  ]);
}
async function unregisterLight() {
  await chrome.scripting.unregisterContentScripts({ ids: [LIGHT_ID] }).catch(() => {});
}

// Reads the light buffer from the page and shapes it like the debugger state.
async function lightState(tabId) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => (window.__bcCapture ? { console: window.__bcCapture.console, requests: window.__bcCapture.requests } : null),
    });
    if (!result) return null;
    const requests = new Map(result.requests.map((r) => [r.id, r]));
    return { requests, order: result.requests.map((r) => r.id), console: result.console, attached: true };
  } catch {
    return null;
  }
}

async function getState(tabId) {
  return mode === "light" ? lightState(tabId) : tabs.get(tabId);
}

function state(tabId) {
  if (!tabs.has(tabId)) tabs.set(tabId, { requests: new Map(), order: [], console: [], attached: false });
  return tabs.get(tabId);
}

function notify(tabId) {
  for (const fn of listeners) fn(tabId);
}

export function onChange(fn) {
  listeners.add(fn);
}

export function isAttached(tabId) {
  return mode === "light" ? lightTabs.has(tabId) : (tabs.get(tabId)?.attached ?? false);
}

export async function stats(tabId) {
  const s = await getState(tabId);
  if (!s) return { requests: 0, console: 0, errors: 0 };
  const errors =
    s.console.filter((c) => c.level === "error").length +
    s.order.filter((id) => {
      const r = s.requests.get(id);
      return r && (r.failed || r.status >= 400);
    }).length;
  return { requests: s.order.length, console: s.console.length, errors };
}

export async function clear(tabId) {
  if (mode === "light") {
    await chrome.scripting
      .executeScript({ target: { tabId }, world: "MAIN", func: () => window.__bcCapture && ((window.__bcCapture.console.length = 0), (window.__bcCapture.requests.length = 0)) })
      .catch(() => {});
    notify(tabId);
    return;
  }
  const s = state(tabId);
  s.requests.clear();
  s.order = [];
  s.console = [];
  notify(tabId);
}

export async function attach(tabId) {
  if (mode === "light") {
    await registerLight(); // future page loads, from the very start
    if (!lightTabs.has(tabId)) {
      // the page that's already open: start recording from now
      await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["capture-main.js"] }).catch(() => {});
      lightTabs.add(tabId);
    }
    notify(tabId);
    return;
  }
  const s = state(tabId);
  if (s.attached) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  s.attached = true;
  const send = (method, params) => chrome.debugger.sendCommand({ tabId }, method, params);
  await send("Network.enable", { maxPostDataSize: 65536 });
  await send("Runtime.enable");
  await send("Log.enable");
  notify(tabId);
}

export async function detach(tabId) {
  if (lightTabs.has(tabId)) {
    lightTabs.delete(tabId);
    if (!lightTabs.size) await unregisterLight();
    notify(tabId);
    return;
  }
  const s = tabs.get(tabId);
  if (!s?.attached) return;
  s.attached = false;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    /* tab already gone */
  }
  notify(tabId);
}

chrome.debugger.onDetach.addListener(({ tabId }) => {
  const s = tabs.get(tabId);
  if (s) s.attached = false;
  notify(tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  lightTabs.delete(tabId);
});
unregisterLight(); // start clean; re-registered when capture is turned on

function pushConsole(s, entry) {
  s.console.push({ time: Date.now(), ...entry });
  if (s.console.length > MAX_CONSOLE) s.console.shift();
}

function previewArg(arg) {
  if (!arg) return "";
  if (arg.type === "string") return arg.value;
  if (arg.value !== undefined) return JSON.stringify(arg.value);
  if (arg.unserializableValue) return arg.unserializableValue;
  if (arg.preview?.properties) {
    const props = arg.preview.properties.map((p) => `${p.name}: ${p.value ?? p.type}`).join(", ");
    return arg.subtype === "array" ? `[${props}]` : `{${props}${arg.preview.overflow ? ", …" : ""}}`;
  }
  return arg.description ?? `[${arg.type}]`;
}

function stackText(st) {
  if (!st?.callFrames?.length) return "";
  return st.callFrames
    .slice(0, 6)
    .map((f) => `    at ${f.functionName || "(anonymous)"} (${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1})`)
    .join("\n");
}

chrome.debugger.onEvent.addListener(async ({ tabId }, method, p) => {
  const s = tabs.get(tabId);
  if (!s?.attached) return;

  switch (method) {
    case "Runtime.consoleAPICalled":
      pushConsole(s, {
        source: "console",
        level: p.type === "warning" ? "warn" : p.type,
        text: p.args.map(previewArg).join(" "),
        stack: p.type === "error" || p.type === "trace" ? stackText(p.stackTrace) : "",
      });
      break;
    case "Runtime.exceptionThrown": {
      const d = p.exceptionDetails;
      pushConsole(s, {
        source: "exception",
        level: "error",
        text: d.exception?.description || d.text,
        stack: stackText(d.stackTrace) || (d.url ? `    at ${d.url}:${d.lineNumber + 1}` : ""),
      });
      break;
    }
    case "Log.entryAdded":
      // Browser-generated messages: CORS failures, CSP violations, deprecations, 404s for resources...
      pushConsole(s, {
        source: `browser:${p.entry.source}`,
        level: p.entry.level === "warning" ? "warn" : p.entry.level,
        text: p.entry.text + (p.entry.url ? ` (${p.entry.url})` : ""),
        stack: "",
      });
      break;

    case "Network.requestWillBeSent": {
      const existing = s.requests.get(p.requestId);
      if (existing && p.redirectResponse) {
        // A redirect reuses the requestId: keep the hop as its own entry.
        const hopId = `${p.requestId}#${existing.redirects ?? 0}`;
        s.requests.set(hopId, { ...existing, id: hopId, status: p.redirectResponse.status, responseHeaders: p.redirectResponse.headers, finished: true });
        s.order.splice(s.order.indexOf(p.requestId), 0, hopId);
      }
      const r = {
        id: p.requestId,
        url: p.request.url,
        method: p.request.method,
        type: p.type ?? "Other",
        requestHeaders: p.request.headers,
        postData: p.request.postData,
        initiator: p.initiator?.type,
        startTime: Date.now(),
        redirects: (existing?.redirects ?? -1) + 1,
      };
      if (!existing) s.order.push(p.requestId);
      s.requests.set(p.requestId, r);
      while (s.order.length > MAX_REQUESTS) s.requests.delete(s.order.shift());
      break;
    }
    case "Network.requestWillBeSentExtraInfo": {
      // Carries the real headers incl. cookies, which requestWillBeSent omits.
      const r = s.requests.get(p.requestId);
      if (r) r.requestHeaders = { ...r.requestHeaders, ...p.headers };
      break;
    }
    case "Network.responseReceived": {
      const r = s.requests.get(p.requestId);
      if (!r) break;
      r.status = p.response.status;
      r.statusText = p.response.statusText;
      r.mimeType = p.response.mimeType;
      r.responseHeaders = p.response.headers;
      r.remoteAddress = p.response.remoteIPAddress;
      r.fromCache = p.response.fromDiskCache || p.response.fromServiceWorker;
      break;
    }
    case "Network.loadingFinished": {
      const r = s.requests.get(p.requestId);
      if (!r) break;
      r.finished = true;
      r.size = p.encodedDataLength;
      r.durationMs = Date.now() - r.startTime;
      if (BODY_TYPES.has(r.type) && isTextual(r.mimeType)) {
        try {
          const body = await chrome.debugger.sendCommand({ tabId }, "Network.getResponseBody", { requestId: p.requestId });
          if (!body.base64Encoded) {
            r.responseBody = body.body.length > MAX_BODY_CHARS ? body.body.slice(0, MAX_BODY_CHARS) + `\n…[truncated, ${body.body.length} chars total]` : body.body;
          }
        } catch {
          /* body evicted or not available */
        }
      }
      break;
    }
    case "Network.loadingFailed": {
      const r = s.requests.get(p.requestId);
      if (!r) break;
      r.failed = true;
      r.finished = true;
      r.errorText = p.errorText + (p.blockedReason ? ` (blocked: ${p.blockedReason})` : "") + (p.corsErrorStatus ? ` (CORS: ${p.corsErrorStatus.corsError})` : "");
      r.durationMs = Date.now() - r.startTime;
      break;
    }
    default:
      return;
  }
  notify(tabId);
});

function isTextual(mime = "") {
  return /json|text|javascript|xml|html|css|graphql|x-www-form-urlencoded/.test(mime);
}

function headersText(h, redact) {
  if (!h) return "";
  return Object.entries(h)
    .map(([k, v]) => `    ${k}: ${redact && SENSITIVE_HEADERS.test(k) ? "[redacted]" : v}`)
    .join("\n");
}

// Compact overview that goes into every question's context.
function consoleLine(c) {
  return `[${new Date(c.time).toISOString().slice(11, 23)}] ${c.level.toUpperCase()} (${c.source}) ${truncate(c.text, 2000)}${c.stack ? "\n" + c.stack : ""}`;
}

function netLine(r) {
  const status = r.failed ? `FAILED ${r.errorText}` : r.status ? `${r.status}` : "pending";
  const extra = [r.type, r.mimeType, r.size != null ? `${r.size}B` : null, r.durationMs != null ? `${r.durationMs}ms` : null, r.fromCache ? "cache" : null]
    .filter(Boolean)
    .join(", ");
  return `${r.id} ${r.method} ${truncate(r.url, 300)} -> ${status} (${extra})`;
}

const isBad = (r) => r.failed || r.status >= 400;

function notes(redact) {
  let out = "";
  if (redact) out += "\n(Sensitive headers such as Authorization and Cookie are redacted.)\n";
  if (mode === "light")
    out += "(Light capture: console, uncaught errors and fetch/XHR with bodies; other resources have timing only; cookies and browser-level messages like CORS details aren't visible. Full capture can be turned on in Settings if needed.)\n";
  return out;
}

// Everything: sent with each message when "Send all" is on.
export async function summary(tabId, { redact = true } = {}) {
  const s = await getState(tabId);
  if (!s || (!s.order.length && !s.console.length)) return null;
  let out = "";
  out += `## Console (${s.console.length} entries)\n${s.console.map(consoleLine).join("\n") || "(empty)"}\n\n`;
  out += `## Network (${s.order.length} requests; ids can be passed to get_network_request for headers and bodies)\n${s.order.map((id) => netLine(s.requests.get(id))).join("\n") || "(empty)"}\n`;
  return out + notes(redact);
}

// Smart mode: a short headline (counts + what's broken). The model pulls the
// rest with get_console / list_network / get_network_request when it needs it.
export async function headline(tabId, { redact = true } = {}) {
  const s = await getState(tabId);
  if (!s || (!s.order.length && !s.console.length)) return null;
  const reqs = s.order.map((id) => s.requests.get(id));
  const bad = reqs.filter(isBad);
  const errors = s.console.filter((c) => c.level === "error");
  const warns = s.console.filter((c) => c.level === "warn").length;
  let out = `DevTools captured ${reqs.length} network requests (${bad.length} failed or 4xx/5xx) and ${s.console.length} console entries (${errors.length} errors, ${warns} warnings).\n`;
  if (bad.length) out += `Failed requests:\n${bad.slice(-8).map((r) => "  " + netLine(r)).join("\n")}${bad.length > 8 ? `\n  …and ${bad.length - 8} more` : ""}\n`;
  if (errors.length) out += `Console errors:\n${errors.slice(-8).map((c) => "  " + truncate(c.text.replace(/\s+/g, " "), 200)).join("\n")}${errors.length > 8 ? `\n  …and ${errors.length - 8} more` : ""}\n`;
  out += "This is only a headline. If the question involves console output, network traffic, errors, APIs, performance or debugging, call get_console, list_network, search_network or get_network_request to see the actual data before answering. If it doesn't, ignore DevTools.\n";
  return out + notes(redact);
}

export async function consoleList(tabId, { level = "all", search = "", limit = 100 } = {}) {
  const s = await getState(tabId);
  if (!s) return "No DevTools capture for this tab.";
  const q = search.toLowerCase();
  const hits = s.console.filter((c) => {
    if (level === "error" && c.level !== "error") return false;
    if (level === "warn" && c.level !== "error" && c.level !== "warn") return false;
    return !q || c.text.toLowerCase().includes(q) || c.stack?.toLowerCase().includes(q);
  });
  if (!hits.length) return `No console entries match (level: ${level}${search ? `, search: "${search}"` : ""}). ${s.console.length} entries in total.`;
  const shown = hits.slice(-limit);
  return `${hits.length} matching console entries${hits.length > shown.length ? ` (showing the last ${shown.length})` : ""}:\n${shown.map(consoleLine).join("\n")}`;
}

export async function networkList(tabId, { filter = "all", url_contains = "", type = "", limit = 100 } = {}) {
  const s = await getState(tabId);
  if (!s) return "No DevTools capture for this tab.";
  const q = url_contains.toLowerCase();
  const t = type.toLowerCase();
  const hits = s.order
    .map((id) => s.requests.get(id))
    .filter((r) => (filter === "failed" ? isBad(r) : true) && (!q || r.url.toLowerCase().includes(q)) && (!t || r.type.toLowerCase() === t));
  if (!hits.length) return `No requests match. ${s.order.length} requests in total.`;
  const shown = hits.slice(-limit);
  return `${hits.length} matching requests${hits.length > shown.length ? ` (showing the last ${shown.length})` : ""}; pass an id to get_network_request for headers and bodies:\n${shown.map(netLine).join("\n")}`;
}

// Full detail for one request: used by the get_network_request tool.
export async function requestDetail(tabId, id, { redact = true } = {}) {
  const r = (await getState(tabId))?.requests.get(id);
  if (!r) return `No request with id ${id}.`;
  return [
    `${r.method} ${r.url}`,
    `Status: ${r.failed ? "FAILED " + r.errorText : `${r.status ?? "pending"} ${r.statusText ?? ""}`}`,
    `Type: ${r.type}  MIME: ${r.mimeType ?? "?"}  Size: ${r.size ?? "?"}B  Time: ${r.durationMs ?? "?"}ms  Remote: ${r.remoteAddress ?? "?"}  Initiator: ${r.initiator ?? "?"}`,
    `Request headers:\n${headersText(r.requestHeaders, redact)}`,
    r.postData ? `Request body:\n${truncate(r.postData, MAX_BODY_CHARS)}` : "Request body: (none)",
    `Response headers:\n${headersText(r.responseHeaders, redact)}`,
    r.responseBody != null ? `Response body:\n${r.responseBody}` : "Response body: (not captured: binary, not text, or not available)",
  ].join("\n");
}

/** Raw console entries (oldest first). */
export async function consoleEntries(tabId) {
  return (await getState(tabId))?.console ?? [];
}

/** Raw captured request (for Copy as cURL / fetch), or null. */
export async function getRequest(tabId, id) {
  return (await getState(tabId))?.requests.get(id) ?? null;
}

/** Captured requests, newest first, for the Requests list. */
export async function requestsList(tabId) {
  const s = await getState(tabId);
  if (!s) return [];
  return s.order.map((id) => s.requests.get(id)).filter(Boolean).reverse()
    .map((r) => ({ id: r.id, method: r.method, url: r.url, status: r.status, failed: r.failed, errorText: r.errorText, type: r.type, durationMs: r.durationMs, size: r.size, timingOnly: r.timingOnly }));
}

export async function searchRequests(tabId, query) {
  const s = await getState(tabId);
  if (!s) return "No capture for this tab.";
  const q = query.toLowerCase();
  const hits = s.order
    .map((id) => s.requests.get(id))
    .filter((r) => [r.url, r.postData, r.responseBody].some((v) => v && v.toLowerCase().includes(q)))
    .slice(0, 30)
    .map((r) => `${r.id} ${r.method} ${truncate(r.url, 200)} -> ${r.status ?? (r.failed ? "FAILED" : "pending")}`);
  return hits.length ? hits.join("\n") : `No request URL or body contains "${query}".`;
}

function truncate(str = "", n) {
  return str.length > n ? str.slice(0, n) + "…" : str;
}
