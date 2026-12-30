// Console & requests: run JavaScript in the page (like typing into the DevTools
// console) and send HTTP requests from the page (with its cookies), each approved
// by the user. Results come back to the model: the value, what was logged, errors,
// and for requests the status, headers and body.
import * as devtools from "./devtools.js";

const MAX_OUT = 20000;
let queue = Promise.resolve(); // one at a time, in order
const serial = (fn) => {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
};
const truncate = (s, n) => (s.length > n ? s.slice(0, n) + `\n…[cut, ${s.length - n} more characters]` : s);

/** Things that always need an explicit OK, even with "Allow all" on (null = routine). */
export function codeRisk(code) {
  const m = code.match(/\b(document\.cookie|localStorage\.(setItem|removeItem|clear)|sessionStorage\.(setItem|removeItem|clear)|indexedDB|location\s*(\.href)?\s*=|location\.(assign|replace|reload)|window\.open|\.submit\(\)|navigator\.sendBeacon|XMLHttpRequest|WebSocket|eval\()/);
  if (m) return `The code uses ${m[0].replace(/\($/, "")}.`;
  const f = code.match(/\bfetch\s*\(([\s\S]*?)\)/);
  if (f && /method\s*:\s*["'`](POST|PUT|PATCH|DELETE)/i.test(code)) return "The code sends a request that can change data.";
  if (f) return "The code sends a network request.";
  return null;
}
export function requestRisk(spec, pageUrl) {
  const method = (spec.method || "GET").toUpperCase();
  let other = null;
  try {
    const u = new URL(spec.url, pageUrl);
    if (pageUrl && u.origin !== new URL(pageUrl).origin) other = u.host;
  } catch {
    /* bad url: perform() will report it */
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) return `${method} requests can change data on the server.`;
  if (other) return `It goes to another site (${other}).`;
  return null;
}

async function decide(ctx, request) {
  if (!ctx.actions) return "off";
  let decision = ctx.allowAll && !request.risk ? "allow" : await ctx.approve(request);
  if (decision === "all") ctx.allowAll = true;
  return decision === "allow" || decision === "all" ? "allow" : "deny";
}
const OFF = "Console & request actions need the 🖱 Actions toggle (above the chat). Tell the user to turn it on if they want this, or give them the code to paste into the DevTools console themselves.";

// ---------- run code ----------
export function runConsole(code, ctx, label) {
  return serial(async () => {
    if (typeof code !== "string" || !code.trim()) throw new Error("code must be a non-empty string");
    if (code.length > 20000) throw new Error("code is too long (20,000 characters max)");
    const request = { kind: "console", icon: "⌨", summary: "run this in the page's console", code, risk: codeRisk(code), label };
    const d = await decide(ctx, request);
    if (d === "off") return OFF;
    if (d === "deny") {
      ctx.report?.("denied", "run code in the console");
      return "The user DENIED running that code. Don't retry it or work around it; ask what they'd like instead.";
    }
    const res = devtools.getMode() === "full" && devtools.isAttached(ctx.tabId) ? await viaDebugger(ctx.tabId, code) : await viaPage(ctx.tabId, code);
    ctx.report?.(res.error ? "failed" : "done", res.error ? `run code: ${res.error.split("\n")[0]}` : "ran code in the console");
    return formatResult(res);
  });
}

function formatResult(res) {
  const parts = [];
  if (res.logs?.length) parts.push(`Logged:\n${res.logs.map((l) => `[${l.level}] ${l.text}`).join("\n")}`);
  if (res.error) parts.push(`Threw: ${res.error}`);
  else parts.push(`Result (${res.type}): ${res.value}`);
  if (res.note) parts.push(res.note);
  return truncate(parts.join("\n"), MAX_OUT);
}

// Full DevTools mode: Runtime.evaluate with replMode, exactly like the console
// (top-level await, works on pages whose CSP blocks eval).
async function viaDebugger(tabId, code) {
  const send = (m, p) => chrome.debugger.sendCommand({ tabId }, m, p);
  const before = (await devtools.stats(tabId)).console;
  const r = await send("Runtime.evaluate", { expression: code, replMode: true, awaitPromise: true, returnByValue: false, userGesture: true, timeout: 15000, objectGroup: "bc-console" });
  let out;
  if (r.exceptionDetails) {
    out = { error: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "error" };
  } else {
    out = { type: r.result.subtype ?? r.result.type, value: await preview(send, r.result) };
  }
  await new Promise((res) => setTimeout(res, 150)); // let console events arrive
  out.logs = await newLogs(tabId, before);
  await send("Runtime.releaseObjectGroup", { objectGroup: "bc-console" }).catch(() => {});
  return out;
}
async function preview(send, obj) {
  if (obj.type === "undefined") return "undefined";
  if (obj.type !== "object" && obj.type !== "function") return obj.unserializableValue ?? JSON.stringify(obj.value);
  if (obj.subtype === "null") return "null";
  if (obj.type === "function" || obj.subtype === "node" || obj.subtype === "error") return obj.description;
  // Turn objects/arrays into JSON in the page (cycles and DOM nodes handled).
  const r = await send("Runtime.callFunctionOn", {
    objectId: obj.objectId,
    returnByValue: true,
    functionDeclaration: `function () {
      const seen = new WeakSet();
      try {
        return JSON.stringify(this, (k, v) => {
          if (v instanceof Node) return v.outerHTML ? v.outerHTML.slice(0, 300) : String(v);
          if (typeof v === "function") return "[function " + (v.name || "anonymous") + "]";
          if (typeof v === "bigint") return v + "n";
          if (v && typeof v === "object") { if (seen.has(v)) return "[circular]"; seen.add(v); }
          if (v instanceof Map) return Object.fromEntries(v);
          if (v instanceof Set) return [...v];
          return v;
        }, 2);
      } catch (e) { return String(this); }
    }`,
  }).catch(() => null);
  return r?.result?.value ?? obj.description;
}
async function newLogs(tabId, before) {
  const s = await devtools.consoleEntries(tabId);
  return s.slice(before).slice(-50).map((c) => ({ level: c.level, text: c.text.slice(0, 2000) }));
}

// Light mode: run in the page's own JavaScript world. Pages whose security policy
// blocks eval refuse this, and we say so.
async function viaPage(tabId, code) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: pageEval, args: [code] });
    return result ?? { error: "no result" };
  } catch (e) {
    return { error: e.message };
  }
}
async function pageEval(code) {
  const logs = [];
  const levels = ["log", "info", "warn", "error", "debug", "table"];
  const orig = {};
  const fmt = (a) => {
    if (typeof a === "string") return a;
    try {
      return JSON.stringify(a);
    } catch {
      return String(a);
    }
  };
  for (const l of levels) {
    orig[l] = console[l];
    console[l] = (...args) => {
      logs.push({ level: l === "table" ? "log" : l, text: args.map(fmt).join(" ").slice(0, 2000) });
      orig[l].apply(console, args);
    };
  }
  const show = (v) => {
    if (v === undefined) return "undefined";
    if (typeof v === "function") return String(v).slice(0, 300);
    if (v instanceof Node) return v.outerHTML?.slice(0, 2000) ?? String(v);
    const seen = new WeakSet();
    try {
      return JSON.stringify(v, (k, x) => (x instanceof Node ? x.outerHTML?.slice(0, 300) : x && typeof x === "object" ? (seen.has(x) ? "[circular]" : (seen.add(x), x)) : x), 2) ?? String(v);
    } catch {
      return String(v);
    }
  };
  try {
    // Like the console: the value of the last expression. Try, without running anything:
    // the whole thing as an expression, then "…; return (last statement)", then plain statements.
    const body = code.trim().replace(/;+\s*$/, "");
    const tries = [`return (${body}\n);`];
    for (const sep of [";", "\n"]) {
      const i = body.lastIndexOf(sep);
      if (i > 0 && body.slice(i + 1).trim()) tries.push(`${body.slice(0, i + 1)}\nreturn (${body.slice(i + 1)}\n);`);
    }
    tries.push(body);
    let fn;
    for (const t of tries) {
      try {
        fn = new Function(`return (async () => {${t}\n})()`); // compiles only; throws SyntaxError if it doesn't parse
        break;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
      }
    }
    if (!fn) fn = new Function(`return (async () => {${body}\n})()`); // rethrows the real error
    const value = await fn();
    return { type: value === null ? "null" : Array.isArray(value) ? "array" : typeof value, value: show(value), logs };
  } catch (e) {
    const csp = /unsafe-eval|Content Security Policy/i.test(String(e?.message));
    return { error: csp ? "This page's security policy blocks running code in Light capture mode. Switch DevTools capture to Full in ⚙ Settings and try again." : String(e?.stack ?? e), logs };
  } finally {
    for (const l of levels) console[l] = orig[l];
  }
}

// ---------- send a request ----------
const FORBIDDEN = /^(cookie|cookie2|host|content-length|connection|origin|referer|user-agent|accept-encoding|accept-charset|date|dnt|expect|keep-alive|te|trailer|transfer-encoding|upgrade|via|sec-.*|proxy-.*|:.*)$/i;
const SECRET = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

/** spec: { from_id?, method?, url?, headers?, body? }. Headers set to null are removed. */
export function sendRequest(spec, ctx) {
  return serial(async () => {
    const tab = await chrome.tabs.get(ctx.tabId).catch(() => null);
    let base = null;
    if (spec.from_id) {
      base = await devtools.getRequest(ctx.tabId, spec.from_id);
      if (!base) return `No captured request with id ${spec.from_id}. Use list_network to find it.`;
    }
    const method = (spec.method || base?.method || "GET").toUpperCase();
    const url = spec.url || base?.url;
    if (!url) throw new Error("url is required (or from_id to replay a captured request)");
    const headers = {};
    for (const [k, v] of Object.entries(base?.requestHeaders ?? {})) if (!FORBIDDEN.test(k)) headers[k.toLowerCase()] = String(v);
    for (const [k, v] of Object.entries(spec.headers ?? {})) {
      if (FORBIDDEN.test(k)) continue;
      if (v === null) delete headers[k.toLowerCase()];
      else headers[k.toLowerCase()] = String(v);
    }
    const body = spec.body !== undefined ? spec.body : base?.postData;
    const real = { method, url, headers, body: ["GET", "HEAD"].includes(method) ? undefined : body };

    // What the user (and the model) see: secrets hidden; the request itself uses the real values.
    const shown = Object.entries(headers).map(([k, v]) => `${k}: ${ctx.redact && SECRET.test(k) ? "<redacted>" : v}`);
    const code = `${method} ${url}${shown.length ? "\n" + shown.join("\n") : ""}${real.body ? `\n\n${truncate(String(real.body), 2000)}` : ""}`;
    const request = { kind: "request", icon: "📡", summary: `send ${method} ${shortUrl(url)}${base ? ` (based on captured request ${spec.from_id})` : ""}`, code, risk: requestRisk({ method, url }, tab?.url), label: spec.label };
    const d = await decide(ctx, request);
    if (d === "off") return OFF;
    if (d === "deny") {
      ctx.report?.("denied", request.summary);
      return `The user DENIED: ${request.summary}. Don't retry it or work around it; ask what they'd like instead.`;
    }
    let res;
    try {
      [{ result: res }] = await chrome.scripting.executeScript({ target: { tabId: ctx.tabId }, world: "MAIN", func: pageFetch, args: [real] });
    } catch (e) {
      res = { error: e.message };
    }
    if (res?.error) {
      ctx.report?.("failed", `${request.summary}: ${res.error}`);
      return `Request failed: ${res.error}${/Failed to fetch|NetworkError|CORS/i.test(res.error) ? " (often CORS or a Content Security Policy: the browser blocked this cross-site request from the page)" : ""}`;
    }
    ctx.report?.("done", `${request.summary} → ${res.status}`);
    const rh = Object.entries(res.headers).map(([k, v]) => `${k}: ${ctx.redact && SECRET.test(k) ? "<redacted>" : v}`).join("\n");
    return truncate(`${method} ${url}\nStatus: ${res.status} ${res.statusText}  Time: ${res.ms}ms${res.redirected ? `  (redirected to ${res.finalUrl})` : ""}\nResponse headers:\n${rh || "(none)"}\nResponse body:\n${res.body}${res.cut ? "\n…[body cut]" : ""}`, MAX_OUT);
  });
}
const shortUrl = (u) => (u.length > 90 ? u.slice(0, 89) + "…" : u);

async function pageFetch({ method, url, headers, body }) {
  const t0 = performance.now();
  try {
    const r = await fetch(url, { method, headers, body, credentials: "include", redirect: "follow" });
    const type = r.headers.get("content-type") || "";
    let text;
    if (/json|text|xml|javascript|html|csv|graphql|x-www-form/i.test(type) || !type) {
      text = await r.text();
      if (/json/i.test(type)) {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          /* leave as is */
        }
      }
    } else {
      const size = (await r.arrayBuffer()).byteLength;
      text = `(binary ${type}, ${size} bytes)`;
    }
    return { status: r.status, statusText: r.statusText, headers: Object.fromEntries(r.headers), body: text.slice(0, 15000), cut: text.length > 15000, ms: Math.round(performance.now() - t0), redirected: r.redirected, finalUrl: r.url };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
