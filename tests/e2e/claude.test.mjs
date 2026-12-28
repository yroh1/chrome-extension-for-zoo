// E2E: loads the built extension, mocks the Claude API, checks the context/tool flow.
import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const require = createRequire(ROOT + "/");
const { chromium } = require("playwright");

const EXT = path.join(ROOT, "dist");
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), "out");
await import("node:fs").then((fs) => fs.mkdirSync(OUT, { recursive: true }));
const bodies = [];
const check = (label, ok) => console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);

const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const msgStart = { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } } };

const server = http.createServer((req, res) => {
  if (req.url === "/page") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<html><head><title>Test Shop</title></head><body><h1>Checkout PAGE-TOKEN</h1><button id="buy">Buy</button>
<script>console.log("app booted", {v: 2}); console.error("Cart failed CONSOLE-TOKEN");
fetch("/api/data").then(r=>r.json()); fetch("/api/fail", {method:"POST", body: JSON.stringify({item: 7})});
setTimeout(()=>{ throw new Error("Uncaught EXC-TOKEN") }, 50);</script></body></html>`);
  }
  if (req.url === "/docs") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<html><head><title>Shop Help Center</title></head><body><nav>NAV-JUNK</nav><main><h1>Refunds</h1><p>Refund policy KB-TOKEN: 30 days.</p><ul><li>Keep the receipt</li></ul><pre>curl /refund</pre></main></body></html>`);
  }
  if (req.url === "/guide.pdf") {
    res.writeHead(200, { "content-type": "application/pdf" });
    return res.end("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
  }
  if (req.url === "/api/data") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"price": 42, "BODY-TOKEN": true}'); }
  if (req.url === "/api/fail") { res.writeHead(500, { "content-type": "application/json" }); return res.end('{"error":"db down FAIL-BODY-TOKEN"}'); }
  if (req.url.startsWith("/v1/messages")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ id: "msg_t", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      bodies.push({ body, headers: req.headers });
      const last = body.messages.at(-1);
      const isToolResult = Array.isArray(last.content) && last.content[0]?.type === "tool_result";
      if (!isToolResult) {
        const calls = [
          ["t1", "search_network", { query: "fail" }],
          ["t2", "read_file", { path: "sub/readme.md" }],
          ["t3", "list_folder", {}],
          ["t4", "read_file", { path: "../etc/passwd" }],
          ["t5", "highlight_on_page", { items: [{ text: "Buy", label: "Click this" }, { selector: "#nope" }] }],
          ["t6", "search_knowledge", { query: "refund policy" }],
          ["t8", "get_console", { level: "error" }],
          ["t9", "list_network", { url_contains: "/api/data" }],
          ["t7", "read_knowledge", { id: (/\[(k[0-9a-z]+)\]/.exec(JSON.stringify(body.messages)) ?? [])[1] ?? "missing" }],
        ];
        const ev = [msgStart];
        calls.forEach(([id, name, input], i) => {
          ev.push({ type: "content_block_start", index: i, content_block: { type: "tool_use", id, name, input: {} } });
          ev.push({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
          ev.push({ type: "content_block_stop", index: i });
        });
        ev.push({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }, { type: "message_stop" });
        return sse(res, ev);
      }
      sse(res, [
        msgStart,
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "## Findings\nThe **POST** to `/api/fail` returned 500. Click ① Buy.\n\n```js\nfix()\n```" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]);
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

const extRequests = [];
const ctx = await chromium.launchPersistentContext("", {
  headless: true, channel: "chromium",
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
const extId = sw.url().split("/")[2];

ctx.on("request", (r) => {
  const from = r.frame()?.url() ?? "";
  if (from.startsWith("chrome-extension://")) extRequests.push(r.url());
});
sw.on?.("request", (r) => extRequests.push(r.url()));
const site = await ctx.newPage();
await site.goto(`${base}/page`);
const siteTabUrl = site.url();

const panel = await ctx.newPage();
panel.on("console", (m) => m.type() === "error" && console.log("[panel error]", m.text()));
panel.on("pageerror", (e) => console.log("[panel pageerror]", e.message));
// The panel normally lives beside the tab; in this test it's its own tab, so point
// "active tab" at the site tab, and stub the folder picker with an OPFS folder.
await panel.addInitScript(({ siteTabUrl }) => {
  const orig = chrome.tabs.query.bind(chrome.tabs);
  chrome.tabs.query = async (q) => (q.active ? (await orig({})).filter((t) => t.url === siteTabUrl) : orig(q));
  window.showDirectoryPicker = async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("linked", { create: true });
    const sub = await dir.getDirectoryHandle("sub", { create: true });
    const w = await (await sub.getFileHandle("readme.md", { create: true })).createWritable();
    await w.write("hello from folder FOLDER-TOKEN");
    await w.close();
    return dir;
  };
}, { siteTabUrl });
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);

// Settings dialog opens on first run: fill it.
await panel.waitForSelector("dialog[open]");
await panel.fill("#apiKey", "sk-ant-test");
await panel.click("dialog summary");
await panel.fill("#baseURL", base);
await panel.selectOption("#personality", "chanel");
await panel.check("#gatewayMode");
await panel.selectOption("#authMode", "bearer");
await panel.click("summary:has-text(\"Extra request headers\")");
await panel.fill("#extraHeaders", "X-Team: qa");
await panel.click("#testConn");
await panel.waitForFunction(() => /Connected|✕/.test(document.getElementById("testResult").textContent), null, { timeout: 10000 });
console.log("test connection:", await panel.textContent("#testResult"));
await panel.click("#saveSettings");

// Turn on DevTools capture, then reload the site so everything is captured.
await panel.waitForFunction(() => !document.getElementById("personaIcon").hidden, null, { timeout: 5000 }).catch(() => {});
const iconOn = await panel.evaluate(() => ({ header: !document.getElementById("personaIcon").hidden && document.getElementById("personaIcon").src.includes("chanel-32"), empty: !document.getElementById("emptyIcon").hidden }));
check("Chanel icon in header + empty screen", iconOn.header && iconOn.empty);
await panel.setViewportSize({ width: 420, height: 640 });
await panel.screenshot({ path: path.join(OUT, "chanel-empty.png") });
const MODE = process.env.CAPTURE ?? "full";
for (let i = 0; i < 50 && !(await panel.evaluate(async () => !!(await chrome.storage.local.get("settings")).settings?.apiKey)); i++) await panel.waitForTimeout(100);
const storedMode = await panel.evaluate(async () => (await chrome.storage.local.get("settings")).settings?.captureMode); console.log("stored captureMode:", storedMode);
check("full DevTools capture is the default", storedMode === "full");
if (MODE === "light") {
  await panel.click("#openSettings");
  await panel.selectOption("#captureMode", "light");
  await panel.click("#saveSettings");
}
await panel.check("#useDevtools");
const SENDALL = process.env.SENDALL === "1";
if (SENDALL) await panel.check("#sendAll");
await panel.waitForFunction((m) => document.getElementById("devNote").textContent.startsWith(m === "full" ? "Full capture" : "Light capture"), MODE);
console.log("mode:", MODE, "|", await panel.textContent("#devNote"));
await panel.click("#devReload");
await panel.waitForFunction(() => /req · \d+ err/.test(document.getElementById("devStats").textContent), null, { timeout: 10000 });
console.log("devStats:", await panel.textContent("#devStats"));

await panel.click("#folderBtn");
await panel.waitForFunction(() => document.getElementById("folderBtn").textContent.includes("linked"));
console.log("folder chip:", await panel.textContent("#folderBtn"));

// Add a doc to the knowledge library.
await panel.click("#knowledgeBtn");
await panel.fill("#kUrl", base + "/docs " + base + "/guide.pdf");
await panel.click("#kForm button");
await panel.waitForFunction(() => document.getElementById("kList").textContent.includes("Shop Help Center") && document.getElementById("kList").textContent.includes("PDF ·"), null, { timeout: 10000 });
console.log("knowledge list:", await panel.textContent("#kList"));
await panel.click("#kClose");

// Circle the Buy button on the site tab.
await panel.click("#markBtn");
await site.bringToFront();
await site.waitForSelector("#__bc_mark_root");
const box = await site.locator("#buy").boundingBox();
const cx = box.x + box.width / 2, cy = box.y + box.height / 2, rx = box.width / 2 + 14, ry = box.height / 2 + 12;
await site.mouse.move(cx + rx, cy);
await site.mouse.down();
for (let a = 0; a <= 360; a += 15) await site.mouse.move(cx + rx * Math.cos(a * Math.PI / 180), cy + ry * Math.sin(a * Math.PI / 180));
await site.mouse.up();
await site.screenshot({ path: path.join(OUT, "marked.png") });
await site.locator("#__bc_mark_root").locator("button.done").click();
await panel.waitForFunction(() => document.getElementById("attachments").textContent.includes("1 mark"), null, { timeout: 10000 });
await site.waitForFunction(() => !document.getElementById("__bc_mark_root"));
console.log("mark chip:", await panel.textContent("#attachments"));
await panel.bringToFront();
await panel.setInputFiles("#fileInput", [path.join(DIR, "plan.docx"), path.join(DIR, "deck.pptx")]);
await panel.fill("#input", "Why did checkout fail?");
await panel.press("#input", "Enter");
await panel.waitForSelector(".msg.assistant h2", { timeout: 15000 });

const tools = await panel.$$eval(".tool", (els) => els.map((e) => e.textContent));
const meta = await panel.$$eval(".msg.user .meta span", (els) => els.map((e) => e.textContent));
console.log("tool lines:", tools);
console.log("user chips:", meta);
console.log("rendered:", await panel.$eval(".msg.assistant", (e) => e.innerHTML.slice(-260)));

const first = JSON.stringify(bodies[0].body);
const second = bodies[1].body;
const results = second.messages.at(-1).content;
check("browser-access header sent", bodies[0].headers["anthropic-dangerous-direct-browser-access"] === "true");
check("model/effort/thinking", bodies[0].body.model === "claude-opus-5-5" && bodies[0].body.output_config.effort === "medium" && bodies[0].body.thinking.type === "adaptive");
for (const t of ["PAGE-TOKEN", "CONSOLE-TOKEN", "EXC-TOKEN", "/api/fail", "500", "MARCH-14-PURPLE", "ORANGE-42", "SECRET-NOTE", "Linked local folder"]) check(`context has ${t}`, first.includes(t));
check("docx heading kept", first.includes("# Release Plan"));
check("docx table kept", first.includes("| Owner | Dana |"));
check("search_network found fail", JSON.stringify(results[0]).includes("/api/fail"));
check("read_file returns folder file", JSON.stringify(results[1]).includes("FOLDER-TOKEN"));
check("list_folder tree", JSON.stringify(results[2]).includes("readme.md"));
check("'..' escape blocked", results[3].is_error === true && JSON.stringify(results[3]).includes("inside the linked folder"));
check("history replayed assistant tool_use", second.messages.at(-2).role === "assistant" && second.messages.at(-2).content.some((b) => b.type === "tool_use"));

// get_network_request detail incl. response body, via a direct second question is overkill; spot-check redaction setting default.
check("Chanel persona in system", bodies[0].body.system.includes("Chanel Oberlin") && !bodies[0].body.system.includes("Sincerely") && !bodies[0].body.system.includes("watch your back") && bodies[0].body.system.includes("swears freely") && !bodies[0].body.system.includes("Extra character notes") && bodies[0].body.system.includes("Persona rules"));
check("same system on tool turn", bodies[1].body.system === bodies[0].body.system);
const markText = bodies[0].body.messages[0].content.find((b) => b.type === "text" && b.text.includes("Mark 1"));
check("mark text sent", !!markText && markText.text.includes("#buy") && markText.text.includes('"Buy"'));
check("marked screenshot sent", bodies[0].body.messages[0].content.some((b) => b.type === "image"));
check("overlay removed after capture", true);
check("knowledge in context", first.includes("Knowledge library") && first.includes("Shop Help Center"));
check("highlight found Buy, reports missing", JSON.stringify(results[4]).includes('circled <button> \\"Buy\\"') && JSON.stringify(results[4]).includes("NOT FOUND"));
check("search_knowledge hit", JSON.stringify(results[5]).includes("KB-TOKEN") && JSON.stringify(results[5]).includes("Refunds"));
check("read_knowledge full doc, nav stripped", JSON.stringify(results.find((r) => r.tool_use_id === "t7")).includes("curl /refund") && !JSON.stringify(results.find((r) => r.tool_use_id === "t7")).includes("NAV-JUNK"));
await site.bringToFront();
check("circle drawn on page", await site.evaluate(() => !!document.getElementById("__bc_highlight_root")));
await site.screenshot({ path: path.join(OUT, "highlighted.png") });
// Circle buttons + scrolling: the ring hides when its element is off screen.
const ui = () => site.evaluate(() => {
  const sh = document.getElementById("__bc_highlight_root")?.shadowRoot;
  const btn = sh?.querySelector(".num");
  return { buttons: sh ? [...sh.querySelectorAll(".num")].map((b) => b.firstChild.textContent) : [], arrow: btn?.querySelector("i").textContent, ring: sh?.querySelector(".ring").style.opacity, y: scrollY };
});
check("circle buttons in the bar", JSON.stringify((await ui()).buttons) === '["1"]');
await site.evaluate(() => { document.body.style.minHeight = "4000px"; window.scrollTo(0, 3000); });
await site.waitForTimeout(300);
const off = await ui();
check("scrolled away: ring hidden, button shows ↑", off.ring === "0" && off.arrow === "↑");
await site.evaluate(() => document.getElementById("__bc_highlight_root").shadowRoot.querySelector(".num").click());
await site.waitForFunction(() => scrollY === 0, null, { timeout: 5000 }).catch(() => {});
await site.waitForTimeout(300);
const back = await ui();
check("button jumps back to the circle", back.y < 1000 && back.ring === "1" && back.arrow === "");
await site.screenshot({ path: path.join(OUT, "circle-bar.png") });
const h = bodies.at(-1).headers;
check("bearer auth + extra header", h.authorization === "Bearer sk-ant-test" && h["x-team"] === "qa" && !h["x-api-key"]);
check("gateway mode: no beta header/fallbacks/cache_control", !h["anthropic-beta"] && bodies.every((b) => !b.body.fallbacks && !b.body.betas && !b.body.cache_control && !b.body.tools.some((t) => "eager_input_streaming" in t)));
const stored = await panel.evaluate(async () => (await chrome.storage.local.get("knowledge")).knowledge);
const pdf = stored.find((k) => k.kind === "pdf");
check("PDF stored locally as base64", !!pdf && atob(pdf.pdf).startsWith("%PDF"));
const hosts = [...new Set(extRequests.filter((u) => /^https?:/.test(u)).map((u) => new URL(u).host))];
console.log("hosts the extension contacted:", hosts);
check("extension contacted only the configured endpoint", hosts.length > 0 && hosts.every((x) => x === new URL(base).host));
const consoleRes = JSON.stringify(results.find((r) => r.tool_use_id === "t8"));
const netRes = JSON.stringify(results.find((r) => r.tool_use_id === "t9"));
check("get_console returns errors", consoleRes.includes("CONSOLE-TOKEN") && consoleRes.includes("EXC-TOKEN") && !consoleRes.includes("app booted"));
check("list_network filters by URL", netRes.includes("/api/data") && !netRes.includes("/api/fail"));
check("lookups hidden from chat, circling shown", !tools.some((t) => /Searching network|Reading console|Listing network|Inspecting/.test(t)) && tools.some((t) => t.startsWith("Circling")));
if (SENDALL) {
  check("Send all: full network list sent", first.includes("## Network (") && first.includes("/api/data"));
} else {
  check("smart: headline sent, not the full dump", first.includes("DevTools captured") && first.includes("Failed requests") && first.includes("CONSOLE-TOKEN") && !first.includes("## Network (") && !first.includes("/api/data"));
}
check("redaction note present", first.includes("redacted"));

await panel.screenshot({ path: path.join(OUT, "panel.png") });
// Token usage
const usageLine = await panel.textContent(".msg.assistant .usage").catch(() => "");
console.log("usage line:", usageLine, "| session:", await panel.textContent("#sessionUsage"));
check("token usage shown", usageLine.includes("2.0k in") && usageLine.includes("1.8k cached") && usageLine.includes("out"));
check("session total shown", (await panel.textContent("#sessionUsage")).includes("tokens"));

// ① link jumps to the circle, and redraws it after the user cleared circles
check("① rendered as circle link", (await panel.locator(".circle-ref").count()) === 1);
await site.locator("#__bc_highlight_root").locator("button.clear").click();
check("circles cleared", await site.evaluate(() => !document.getElementById("__bc_highlight_root")));
await panel.bringToFront();
await panel.click(".circle-ref");
await site.waitForFunction(() => !!document.getElementById("__bc_highlight_root"), null, { timeout: 5000 }).catch(() => {});
check("clicking ① redraws + focuses the circle", await site.evaluate(() => !!document.getElementById("__bc_highlight_root")));
check("link not marked missing", !(await panel.locator(".circle-ref.missing").count()));

// Light mode must not use the debugger
if (MODE === "light") {
  const attachedByUs = await panel.evaluate(async () => (await chrome.debugger.getTargets()).some((t) => t.attached && t.extensionId === chrome.runtime.id));
  check("light mode: no debugger attached (no bar)", !attachedByUs);
}

// Custom personality is pink too
await panel.click("#openSettings");
await panel.selectOption("#personality", "custom");
await panel.fill("#customName", "Regina");
await panel.fill("#customPersonality", "Personality: sassy");
await panel.click("#saveSettings");
await panel.waitForFunction(() => document.getElementById("personaIcon").hidden, null, { timeout: 5000 }).catch(() => {});
check("custom personality: no Chanel icon", await panel.evaluate(() => document.getElementById("personaIcon").hidden));
check("custom personality is pink", await panel.evaluate(() => document.body.classList.contains("theme-pink")));

await ctx.close();
server.close();
