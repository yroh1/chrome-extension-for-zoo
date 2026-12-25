// Light DevTools capture. Runs inside the page (main world) from the moment it
// starts loading, so Chrome's "started debugging this browser" bar never appears.
// Records console output, uncaught errors, and fetch/XHR traffic with bodies,
// plus timing for every other resource. Buffer: window.__bcCapture.
(() => {
  if (window.__bcCapture) return;
  const MAX = 500;
  const BODY = 20000;
  const cap = { console: [], requests: [], seq: 0, started: Date.now() };
  Object.defineProperty(window, "__bcCapture", { value: cap, enumerable: false });

  const push = (arr, v) => {
    arr.push(v);
    if (arr.length > MAX) arr.shift();
  };
  const trunc = (s) => (typeof s === "string" && s.length > BODY ? s.slice(0, BODY) + `\n…[truncated, ${s.length} chars total]` : s);
  const textual = (t = "") => /json|text|javascript|xml|html|css|graphql|x-www-form-urlencoded/.test(t);

  // ---- console ----
  const fmt = (a) => {
    if (typeof a === "string") return a;
    if (a instanceof Error) return `${a.name}: ${a.message}`;
    if (a instanceof Element) return `<${a.localName}${a.id ? "#" + a.id : ""}>`;
    try {
      return JSON.stringify(a)?.slice(0, 2000) ?? String(a);
    } catch {
      return String(a);
    }
  };
  const stackOf = (e) => (e?.stack ? e.stack.split("\n").slice(1, 7).map((l) => "    " + l.trim()).join("\n") : "");
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    console[level] = function (...args) {
      try {
        push(cap.console, {
          time: Date.now(),
          source: "console",
          level,
          text: args.map(fmt).join(" "),
          stack: level === "error" ? stackOf(args.find((a) => a instanceof Error) ?? new Error()) : "",
        });
      } catch {
        /* never break the page */
      }
      return orig.apply(this, args);
    };
  }
  addEventListener("error", (e) => {
    if (e.target && e.target !== window && (e.target.src || e.target.href)) {
      push(cap.console, { time: Date.now(), source: "resource", level: "error", text: `Failed to load ${e.target.localName}: ${e.target.src || e.target.href}`, stack: "" });
    } else {
      push(cap.console, { time: Date.now(), source: "exception", level: "error", text: e.error ? `Uncaught ${e.error.name}: ${e.error.message}` : `Uncaught ${e.message}`, stack: stackOf(e.error) || (e.filename ? `    at ${e.filename}:${e.lineno}:${e.colno}` : "") });
    }
  }, true);
  addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    push(cap.console, { time: Date.now(), source: "exception", level: "error", text: `Unhandled promise rejection: ${r instanceof Error ? `${r.name}: ${r.message}` : fmt(r)}`, stack: stackOf(r) });
  });
  document.addEventListener("securitypolicyviolation", (e) => {
    push(cap.console, { time: Date.now(), source: "browser:security", level: "error", text: `CSP blocked ${e.blockedURI || "inline"} (${e.violatedDirective})`, stack: "" });
  });

  // ---- network: fetch ----
  const headersObj = (h) => {
    const o = {};
    try {
      new Headers(h ?? {}).forEach((v, k) => (o[k] = v));
    } catch {
      /* ignore */
    }
    return o;
  };
  const bodyText = (b) => (typeof b === "string" ? b : b instanceof URLSearchParams ? b.toString() : b instanceof FormData ? "[FormData]" : b ? `[${b.constructor?.name ?? "body"}]` : undefined);

  const origFetch = window.fetch;
  window.fetch = async function (input, init = {}) {
    const req = input instanceof Request ? input : null;
    const r = {
      id: `L${++cap.seq}`,
      url: new URL(req ? req.url : String(input), location.href).href,
      method: (init.method || req?.method || "GET").toUpperCase(),
      type: "Fetch",
      requestHeaders: headersObj(init.headers ?? req?.headers),
      postData: trunc(bodyText(init.body)),
      startTime: Date.now(),
    };
    push(cap.requests, r);
    try {
      const res = await origFetch.apply(this, arguments);
      Object.assign(r, { status: res.status, statusText: res.statusText, mimeType: res.headers.get("content-type")?.split(";")[0], responseHeaders: headersObj(res.headers), durationMs: Date.now() - r.startTime, finished: true });
      if (textual(r.mimeType) && res.type !== "opaque") {
        res.clone().text().then((t) => {
          r.responseBody = trunc(t);
          r.size = t.length;
        }, () => {});
      }
      return res;
    } catch (e) {
      Object.assign(r, { failed: true, finished: true, errorText: `${e.name}: ${e.message} (often CORS, offline, or blocked)`, durationMs: Date.now() - r.startTime });
      throw e;
    }
  };

  // ---- network: XMLHttpRequest ----
  const X = XMLHttpRequest.prototype;
  const open = X.open, send = X.send, setHeader = X.setRequestHeader;
  X.open = function (method, url) {
    this.__bc = { id: `L${++cap.seq}`, url: new URL(String(url), location.href).href, method: String(method).toUpperCase(), type: "XHR", requestHeaders: {} };
    return open.apply(this, arguments);
  };
  X.setRequestHeader = function (k, v) {
    if (this.__bc) this.__bc.requestHeaders[k.toLowerCase()] = v;
    return setHeader.apply(this, arguments);
  };
  X.send = function (body) {
    const r = this.__bc;
    if (r) {
      r.postData = trunc(bodyText(body));
      r.startTime = Date.now();
      push(cap.requests, r);
      this.addEventListener("loadend", () => {
        r.finished = true;
        r.durationMs = Date.now() - r.startTime;
        if (this.status === 0) {
          r.failed = true;
          r.errorText = "Network error (often CORS, offline, or blocked)";
          return;
        }
        r.status = this.status;
        r.statusText = this.statusText;
        r.mimeType = this.getResponseHeader("content-type")?.split(";")[0];
        r.responseHeaders = Object.fromEntries(
          this.getAllResponseHeaders().trim().split(/\r?\n/).filter(Boolean).map((l) => [l.slice(0, l.indexOf(":")).trim().toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]),
        );
        if ((this.responseType === "" || this.responseType === "text") && textual(r.mimeType)) {
          r.responseBody = trunc(this.responseText);
          r.size = this.responseText.length;
        }
      });
    }
    return send.apply(this, arguments);
  };

  // ---- everything else (document, scripts, css, images…): timing + status ----
  const seen = new Set();
  const addEntry = (e) => {
    if (e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest" || seen.has(e.name + e.startTime)) return;
    seen.add(e.name + e.startTime);
    const status = e.responseStatus || undefined;
    push(cap.requests, {
      id: `L${++cap.seq}`,
      url: e.name,
      method: "GET",
      type: e.entryType === "navigation" ? "Document" : { script: "Script", link: "Stylesheet", css: "Stylesheet", img: "Image", image: "Image" }[e.initiatorType] ?? "Other",
      status,
      size: e.transferSize || e.encodedBodySize || undefined,
      durationMs: Math.round(e.duration),
      fromCache: e.transferSize === 0 && e.decodedBodySize > 0,
      finished: true,
      startTime: cap.started + e.startTime,
      timingOnly: true,
    });
  };
  try {
    new PerformanceObserver((list) => list.getEntries().forEach(addEntry)).observe({ type: "resource", buffered: true });
    new PerformanceObserver((list) => list.getEntries().forEach(addEntry)).observe({ type: "navigation", buffered: true });
  } catch {
    /* old browser */
  }
})();
