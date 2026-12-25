#!/usr/bin/env node
// Local model proxy for Browser Copilot. No dependencies; Node 18+.
//
// Why: Ollama (and some other local servers) refuse requests that come from a
// browser extension (they check the Origin header). This proxy sits in front of
// the model server on your machine, accepts requests only from Chrome
// extensions, strips the browser headers, and streams the answer back.
// You don't have to change Ollama's settings.
//
// Usage:
//   node local-model-proxy.mjs                       # Ollama on 127.0.0.1:11434 -> proxy on 127.0.0.1:11435
//   node local-model-proxy.mjs --target http://127.0.0.1:1234     # LM Studio
//   node local-model-proxy.mjs --target http://gpu-box:8000 --api-key "$VLLM_KEY"   # vLLM elsewhere
//   node local-model-proxy.mjs --allow-origin chrome-extension://<your-extension-id>
//
// Then in Browser Copilot: ⚙ Settings -> Provider: OpenAI-compatible,
// Base URL: http://127.0.0.1:11435/v1
//
// Options (or environment variables):
//   --target URL        model server            (PROXY_TARGET, default http://127.0.0.1:11434)
//   --port N            port to listen on       (PROXY_PORT, default 11435)
//   --host ADDR         address to listen on    (PROXY_HOST, default 127.0.0.1: this machine only)
//   --api-key KEY       sent upstream as "Authorization: Bearer KEY", so the key
//                       never has to be stored in the browser   (UPSTREAM_API_KEY)
//   --allow-origin O    origins allowed in, comma-separated; default any
//                       chrome-extension:// origin. Websites are always refused.
//   --quiet             no per-request log lines

import http from "node:http";
import https from "node:https";

const args = process.argv.slice(2);
const opt = (name, env, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : (process.env[env] ?? def);
};
if (args.includes("--help") || args.includes("-h")) {
  console.log("See the comment at the top of this file for usage.");
  process.exit(0);
}

const target = new URL(opt("target", "PROXY_TARGET", "http://127.0.0.1:11434"));
const port = Number(opt("port", "PROXY_PORT", "11435"));
const host = opt("host", "PROXY_HOST", "127.0.0.1");
const apiKey = opt("api-key", "UPSTREAM_API_KEY", "");
const allowed = (opt("allow-origin", "PROXY_ALLOW_ORIGIN", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const quiet = args.includes("--quiet");
const client = target.protocol === "https:" ? https : http;

// Requests from websites you visit must never reach your model (they could run
// prompts on your GPU or read answers). Only Chrome extensions and non-browser
// tools (no Origin header, e.g. curl) get through.
function originAllowed(origin) {
  if (!origin) return true;
  if (allowed.length) return allowed.includes(origin);
  return origin.startsWith("chrome-extension://");
}

function cors(origin) {
  return origin
    ? {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "content-type, authorization",
        "access-control-max-age": "600",
        vary: "origin",
      }
    : {};
}

const DROP = new Set(["host", "origin", "referer", "connection", "content-length", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]);

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  const started = Date.now();
  const log = (status) => quiet || console.log(`${new Date().toISOString().slice(11, 19)} ${req.method} ${req.url} -> ${status} (${Date.now() - started} ms)`);

  if (!originAllowed(origin)) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Origin ${origin} is not allowed by local-model-proxy.` } }));
    return log("403 origin refused");
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors(origin));
    res.end();
    return log(204);
  }

  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k) && !k.startsWith("sec-")) headers[k] = v;
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  else if (headers.authorization === "Bearer ") delete headers.authorization;

  const basePath = target.pathname.replace(/\/$/, "");
  const upstream = client.request(
    { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: basePath + req.url, headers },
    (up) => {
      const h = { ...up.headers, ...cors(origin) };
      delete h["access-control-allow-origin"];
      Object.assign(h, cors(origin));
      res.writeHead(up.statusCode ?? 502, h);
      up.pipe(res); // streams token by token
      up.on("end", () => log(up.statusCode));
    },
  );
  upstream.on("error", (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json", ...cors(origin) });
      res.end(JSON.stringify({ error: { message: `local-model-proxy couldn't reach ${target.origin}: ${e.code ?? e.message}. Is the model server running?` } }));
    } else res.end();
    log(`502 ${e.code ?? e.message}`);
  });
  // The browser went away mid-answer (user pressed Stop): stop the model too.
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
});

server.on("error", (e) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${port} is already in use. Pick another with --port.` : e.message);
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`local-model-proxy: http://${host}:${port}  ->  ${target.origin}${target.pathname === "/" ? "" : target.pathname}`);
  console.log(`In Browser Copilot use base URL: http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/v1`);
  console.log(`Allowed origins: ${allowed.length ? allowed.join(", ") : "any chrome-extension://"}${apiKey ? " · upstream key: set" : ""}`);
  if (host !== "127.0.0.1" && host !== "localhost") console.log("Warning: listening beyond this machine. Anyone on the network can use your model.");
});
