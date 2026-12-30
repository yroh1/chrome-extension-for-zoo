// E2E for: run_in_console (Full + Light capture, CSP page) and send_request
// (new + replay with hidden auth), approvals, Allow all, risk, deny, feature off.
import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const require = createRequire(ROOT + "/");
const { chromium } = require("playwright");
const EXT = path.join(ROOT, "dist");
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), "out");
await import("node:fs").then((fs) => fs.mkdirSync(OUT, { recursive: true }));
const check = (label, ok) => console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

const bodies = [];
const apiHits = [];
const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const start = { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } };
const toolTurn = (id, name, input) => [start, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }, { type: "message_stop" }];
const textTurn = (text) => [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }, { type: "message_stop" }];
const question = (msgs) => {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = msgs[i].content;
    if (msgs[i].role === "user" && Array.isArray(c) && c[0]?.type !== "tool_result") return c.map((b) => b.text ?? "").join(" ");
  }
  return "";
};

const PAGE = (csp) => `<html><head><title>Console Page</title>${csp ? `<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'nonce-n1'">` : ""}</head><body>
<h1>Store</h1><div id="cart" data-items="3">Cart</div>
<script nonce="n1">window.app = { user: { name: "Chanel", role: "queen" }, cart: [1, 2, 3] }; localStorage.setItem("theme", "pink");
fetch("/api/orders?page=1", { headers: { Authorization: "Bearer REAL-SECRET", "X-Client": "web" } });</script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === "/page" || req.url === "/csp") {
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=COOKIE-1; Path=/" });
    return res.end(PAGE(req.url === "/csp"));
  }
  if (req.url.startsWith("/api/")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      apiHits.push({ method: req.method, url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, client: req.headers["x-client"], body: raw });
      res.writeHead(req.url.includes("missing") ? 404 : 200, { "content-type": "application/json", "x-request-id": "rid-9" });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, got: raw || null }));
    });
    return;
  }
  if (req.url.startsWith("/v1/messages")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      if (!body.stream) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "t", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      bodies.push(body);
      const q = question(body.messages);
      const last = body.messages.at(-1).content;
      const lastId = Array.isArray(last) && last[0]?.type === "tool_result" ? last[0].tool_use_id : null;
      const script = (steps) => {
        const s = steps[lastId];
        return sse(res, s ? toolTurn(...s) : textTurn("Done."));
      };
      if (q.includes("RUNJS"))
        return script({
          null: ["j1", "run_in_console", { code: "console.log('cart is', app.cart.length); console.warn('careful'); ({ user: app.user, items: document.querySelector('#cart').dataset.items })", label: "check the cart" }],
          j1: ["j2", "run_in_console", { code: "const r = await fetch('/api/me'); (await r.json()).url" }],
          j2: ["j3", "run_in_console", { code: "let x = 2;\nx * 21" }],
          j3: ["j4", "run_in_console", { code: "notDefined.foo" }],
          j4: ["j5", "run_in_console", { code: "localStorage.clear()" }],
        });
      if (q.includes("REQ")) {
        if (!lastId) return sse(res, toolTurn("r0", "list_network", { url_contains: "/api/orders" }));
        if (lastId === "r0") {
          const id = (/(?:^|\n)(\S+) GET \S*\/api\/orders/.exec(String(last[0].content)) ?? [])[1] ?? "none";
          return sse(res, toolTurn("r1", "send_request", { from_id: id, url: "/api/orders?page=2", label: "get page 2" }));
        }
        return script({
          r1: ["r2", "send_request", { url: "/api/missing" }],
          r2: ["r3", "send_request", { method: "POST", url: "/api/orders", headers: { "content-type": "application/json" }, body: '{"qty":2}' }],
          r3: ["r4", "send_request", { method: "DELETE", url: "/api/orders/7" }],
        });
      }
      if (q.includes("CSPJS")) return script({ null: ["c1", "run_in_console", { code: "document.title + ' / ' + app.user.role" }] });
      if (q.includes("LIGHTJS")) return script({ null: ["l1", "run_in_console", { code: "console.log('hi from light'); app.cart.reduce((a, b) => a + b)" }] });
      if (q.includes("OFFJS")) return script({ null: ["o1", "run_in_console", { code: "1+1" }] });
      return sse(res, textTurn("Plain."));
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

const ctx = await chromium.launchPersistentContext("", { headless: true, channel: "chromium", args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
const extId = sw.url().split("/")[2];
const site = await ctx.newPage();
await site.goto(`${base}/page`);
const panel = await ctx.newPage();
panel.on("pageerror", (e) => console.log("[panel pageerror]", e.message));
await panel.addInitScript((origin) => {
  const orig = chrome.tabs.query.bind(chrome.tabs);
  chrome.tabs.query = async (q) => (q.active ? (await orig({})).filter((t) => t.url.startsWith(origin)) : orig(q));
}, base);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
await panel.waitForSelector("dialog[open]");
await panel.fill("#apiKey", "sk-ant-test");
await panel.click("dialog summary");
await panel.fill("#baseURL", base);
await panel.click("#saveSettings");
await until(() => panel.evaluate(async () => !!(await chrome.storage.local.get("settings")).settings?.apiKey));

const idle = () => panel.waitForFunction(() => document.getElementById("send").textContent === "➤", null, { timeout: 30000 });
const ask = async (t) => (await panel.fill("#input", t), await panel.press("#input", "Enter"));
const toolResult = (id) => {
  for (const b of bodies) for (const m of b.messages) if (Array.isArray(m.content)) for (const c of m.content) if (c.tool_use_id === id) return typeof c.content === "string" ? c.content : JSON.stringify(c.content);
  return "";
};
const card = async (includes) => {
  try {
    await panel.waitForFunction((t) => document.querySelector(".approval")?.textContent.includes(t), includes, { timeout: 15000 });
  } catch (e) {
    console.log("NO CARD for", includes, "| chat:", await panel.evaluate(() => [...document.querySelectorAll(".msg.assistant")].at(-1)?.innerText), "| results:", ["j1","j2","j3","j4","j5"].map(toolResult));
    throw e;
  }
  return panel.textContent(".approval");
};

// ---- Full DevTools capture ----
await panel.check("#useDevtools");
await panel.click("#devReload");
await site.waitForLoadState("load");
await site.waitForTimeout(800);

// Actions toggle off -> refused
await ask("OFFJS add");
await idle();
check("Actions toggle off: refused, AI told to turn it on", toolResult("o1").includes("🖱 Actions toggle"));

await panel.check("#useActions");
await ask("RUNJS check things");
let c = await card("check the cart");
check("approval card shows the exact code", c.includes("Run this in the page's console") && c.includes("console.log('cart is', app.cart.length)") && !!(await panel.$(".approval pre.code")));
await panel.screenshot({ path: path.join(OUT, "console-approval.png") });
await panel.click(".approval >> text=Allow all for this answer");
c = await card("fetch('/api/me')");
check("code that sends a request always asks", c.includes("sends a network request") && !c.includes("Allow all for this answer"));
await panel.click(".approval button.allow");
// j3 (plain) + j4 (throws) run without asking; j5 (localStorage.clear) is risky
c = await card("localStorage.clear()");
check("storage-changing code always asks", c.includes("localStorage.clear"));
await panel.click(".approval button.deny");
await idle();
const j1 = toolResult("j1");
check("result: value as JSON", j1.includes('"name": "Chanel"') && j1.includes('"items": "3"'));
check("result: logs captured (log + warn)", j1.includes("cart is 3") && /\[warn(ing)?\] careful/.test(j1));
check("top-level await works", toolResult("j2").includes('"/api/me"') && apiHits.some((h) => h.url === "/api/me"));
check("statements + let: last value returned", toolResult("j3").includes("42"));
check("errors reported", toolResult("j4").includes("Threw:") && toolResult("j4").includes("notDefined"));
check("denied code not run", toolResult("j5").includes("DENIED") && (await site.evaluate(() => localStorage.getItem("theme"))) === "pink");
const lines = await panel.evaluate(() => [...document.querySelectorAll(".tool")].map((t) => t.textContent));
check("chat shows done / failed / denied lines", lines.some((l) => l.startsWith("✓ Did: ran code")) && lines.some((l) => l.startsWith("⚠ Couldn't: run code")) && lines.some((l) => l.startsWith("✕ You denied")));

// ---- Requests ----
apiHits.length = 0;
await ask("REQ get the next page");
c = await card("get page 2");
check("replay card: secret hidden, other headers shown", c.includes("GET /api/orders?page=2") && c.includes("authorization: <redacted>") && c.includes("x-client: web") && !c.includes("REAL-SECRET"));
await panel.click(".approval >> text=Allow all for this answer");
c = await card("POST /api/orders");
check("POST always asks", c.includes("can change data") && c.includes('{"qty":2}'));
await panel.click(".approval button.allow");
c = await card("DELETE");
await panel.click(".approval button.deny");
await idle();
const replay = apiHits.find((h) => h.url === "/api/orders?page=2");
check("replay used the real auth + cookies", replay?.auth === "Bearer REAL-SECRET" && replay.client === "web" && replay.cookie?.includes("sid=COOKIE-1"));
const r1 = toolResult("r1");
check("AI sees status, headers, pretty JSON, never the secret", r1.includes("Status: 200") && r1.includes("x-request-id: rid-9") && r1.includes('"ok": true') && !r1.includes("REAL-SECRET"));
check("404 reported (Allow all, same-site GET, no card)", toolResult("r2").includes("Status: 404"));
check("POST sent with body", apiHits.some((h) => h.method === "POST" && h.body === '{"qty":2}'));
check("denied DELETE not sent", !apiHits.some((h) => h.method === "DELETE") && toolResult("r4").includes("DENIED"));
await panel.screenshot({ path: path.join(OUT, "requests-chat.png") });

// ---- Light capture mode on a strict-CSP page ----
await panel.click("#openSettings");
await panel.waitForSelector("dialog[open]");
await panel.selectOption("#captureMode", "light");
await panel.click("#saveSettings");
await panel.waitForTimeout(500);
await site.goto(`${base}/csp`);
await site.waitForTimeout(500);
await ask("CSPJS what is it");
await card("document.title");
await panel.click(".approval button.allow");
await idle();
const light = toolResult("c1");
check("Light mode + CSP page: clear advice to switch to Full", light.includes("switch DevTools capture to Full") || light.includes("Switch DevTools capture to Full") || light.includes("Console Page / queen"));
console.log("light/csp result:", light.slice(0, 160));

await site.goto(`${base}/page`);
await site.waitForTimeout(500);
await ask("LIGHTJS sum");
await card("hi from light");
await panel.click(".approval button.allow");
await idle();
check("Light mode, normal page: value + logs", toolResult("l1").includes("Result (number): 6") && toolResult("l1").includes("hi from light"));

// ---- Feature off ----
await panel.click("#openSettings");
await panel.waitForSelector("dialog[open]");
await panel.uncheck("#featConsole");
await panel.click("#saveSettings");
await panel.waitForTimeout(400);
await ask("plain");
await idle();
const tools = bodies.at(-1).tools.map((t) => t.name);
check("feature off: tools + prompt lines removed", !tools.includes("run_in_console") && !tools.includes("send_request") && !JSON.stringify(bodies.at(-1).system).includes("run_in_console"));

await ctx.close();
server.close();
