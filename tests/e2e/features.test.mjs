// E2E for: page actions with approval, rage arrows, slash commands,
// right-click "Ask about this", and the toolbar error badge.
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
const bodies = [];
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const start = { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } };
const toolTurn = (id, name, input) => [
  start,
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];
const textTurn = (text) => [
  start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
  { type: "message_stop" },
];

// Which question this turn is about: the last plain user message's text.
const question = (msgs) => {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = msgs[i].content;
    if (msgs[i].role === "user" && Array.isArray(c) && c[0]?.type !== "tool_result") return c.map((b) => b.text ?? "").join(" ");
  }
  return "";
};

const server = http.createServer((req, res) => {
  if (req.url === "/page") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<html><head><title>Form Page</title></head><body style="min-height:3000px">
<h1>Orders</h1>
<form id="f" action="/ordered" onsubmit="window.submitted = true; return false;">
  <label for="email">Email</label> <input id="email" />
  <select id="size"><option value="s">Small</option><option value="l">Large</option></select>
  <button type="button" id="save" onclick="document.title='Saved'; fetch('/api/fail')">Save draft</button>
  <button id="order">Place order</button>
</form>
<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40">
<input id="nolabel"> <p style="color:#c8c8c8">Faint text FAINT-TOKEN</p>
<script>console.error("boot error BADGE-1"); fetch("/api/auth?x=1", { headers: { Authorization: "Bearer SECRET-TOK", "X-Trace": "t1" } });</script></body></html>`);
  }
  if (req.url === "/api/fail") return res.writeHead(500).end("{}");
  if (req.url.startsWith("/api/auth")) return res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  if (req.url.startsWith("/v1/messages")) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ id: "t", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      bodies.push(body);
      const q = question(body.messages);
      const last = body.messages.at(-1).content;
      const lastId = Array.isArray(last) && last[0]?.type === "tool_result" ? last[0].tool_use_id : null;
      if (q.includes("ACTOFF")) return sse(res, lastId ? textTurn("ok") : toolTurn("off1", "page_action", { action: "click", text: "Save draft" }));
      if (q.includes("ACTNOW")) {
        const steps = {
          null: ["a1", "page_action", { action: "type", text: "Email", value: "chanel@kkt.edu", label: "fill in your email" }],
          a1: ["a2", "page_action", { action: "select", selector: "#size", value: "Large" }],
          a2: ["a3", "page_action", { action: "click", text: "Save draft" }],
          a3: ["a4", "page_action", { action: "click", text: "Place order" }],
        };
        const s = steps[lastId];
        return sse(res, s ? toolTurn(...s) : textTurn("All done."));
      }
      if (q.includes("CURLQ")) {
        if (!lastId) return sse(res, toolTurn("q1", "list_network", { url_contains: "/api/auth" }));
        if (lastId === "q1") {
          const id = (/(?:^|\n)(\S+) GET \S*\/api\/auth/.exec(String(last[0].content)) ?? [])[1] ?? "none";
          return sse(res, toolTurn("q2", "request_as_code", { id, format: "curl" }));
        }
        if (lastId === "q2") return sse(res, toolTurn("q3", "run_audit", { kind: "performance" }));
        return sse(res, textTurn("Here you go."));
      }
      if (q.includes("SLOWQ")) {
        // Slow model: the panel's "Thinking…" timer should tick meanwhile.
        if (!lastId) return setTimeout(() => sse(res, toolTurn("s1", "highlight_on_page", { items: [{ text: "Orders" }] })), 300);
        return setTimeout(() => sse(res, textTurn("Slow answer ①.")), 2200);
      }
      if (q.includes("CIRCLE")) return sse(res, lastId ? textTurn("Press ① now.") : toolTurn("c1", "highlight_on_page", { items: [{ text: "Save draft", label: "this one" }] }));
      return sse(res, textTurn("Plain answer."));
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
const siteUrl = site.url();
const panel = await ctx.newPage();
panel.on("pageerror", (e) => console.log("[panel pageerror]", e.message));
await panel.addInitScript((siteUrl) => {
  const orig = chrome.tabs.query.bind(chrome.tabs);
  window.__copied = [];
  navigator.clipboard.writeText = async (t) => void window.__copied.push(t);
  chrome.tabs.query = async (q) => (q.active ? (await orig({})).filter((t) => t.url.startsWith(siteUrl.split("/page")[0])) : orig(q));
}, siteUrl);
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
await panel.waitForSelector("dialog[open]");
await panel.fill("#apiKey", "sk-ant-test");
await panel.click("dialog summary");
await panel.fill("#baseURL", base);
await panel.selectOption("#rageArrows", "3");
await panel.fill("#customCommands", "/hello: Say HELLO-CMD");
await panel.click("#saveSettings");
await until(() => panel.evaluate(async () => (await chrome.storage.local.get("settings")).settings?.rageArrows === 3));

const lastAnswer = () => panel.evaluate(() => [...document.querySelectorAll(".msg.assistant")].at(-1)?.innerText ?? "");
const idle = () => panel.waitForFunction(() => document.getElementById("send").textContent === "➤", null, { timeout: 20000 });
async function ask(text) {
  await panel.fill("#input", text);
  await panel.press("#input", "Enter");
}
const toolResult = (id) => {
  for (const b of bodies) for (const m of b.messages) if (Array.isArray(m.content)) for (const c of m.content) if (c.tool_use_id === id) return JSON.stringify(c.content);
  return "";
};

// ---- Error badge (DevTools on) ----
await panel.check("#useDevtools");
await panel.click("#devReload");
await site.waitForLoadState("load");
await site.waitForTimeout(800);
const tabId = await panel.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, siteUrl);
const badge = () => panel.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
await until(async () => (await badge()) !== "");
check("badge shows new errors", Number(await badge()) >= 1);

// ---- Actions off: the tool refuses ----
await ask("ACTOFF please click save");
await idle();
check("actions off: AI told to ask for the toggle", toolResult("off1").includes("turned off") && !(await site.evaluate(() => document.title === "Saved")));
check("badge cleared after asking", (await badge()) === "");

// ---- Actions on: approve, allow-all, risky always asks, deny ----
await panel.check("#useActions");
await ask("ACTNOW fill the form");
await panel.waitForSelector(".approval", { timeout: 10000 });
const card1 = await panel.textContent(".approval");
check("approval card shows the action + why", card1.includes('Type "chanel@kkt.edu" into') && card1.includes("fill in your email") && card1.includes("Allow all"));
check("target outlined on the page while waiting", await site.evaluate(() => !!document.getElementById("__bc_action_preview")));
await panel.click(".approval >> text=Allow all for this answer");
// a2 (select) and a3 (Save draft) run without asking; a4 (Place order) submits a form -> always asks
await panel.waitForFunction(() => document.querySelector(".approval")?.textContent.includes("Place order"), null, { timeout: 15000 });
const card4 = await panel.textContent(".approval");
check("form submit asks even with Allow all, no Allow-all button", card4.includes("submits a form") && !card4.includes("Allow all for this answer"));
check("typed into the field (React-safe setter)", (await site.inputValue("#email")) === "chanel@kkt.edu");
check("selected dropdown option", (await site.inputValue("#size")) === "l");
check("clicked Save draft", (await site.title()) === "Saved");
await panel.click(".approval >> text=Deny");
await idle();
check("denied: form not submitted", !(await site.evaluate(() => window.submitted === true)));
check("result reports what changed", toolResult("a3").includes("Done: click") && toolResult("a3").includes('title is now \\"Saved\\"') && toolResult("a3").includes("new network request"));
check("denial reported to the AI", toolResult("a4").includes("DENIED"));
const lines = await panel.evaluate(() => [...document.querySelectorAll(".tool")].map((t) => t.textContent));
check("chat shows done + denied lines", lines.some((l) => l.startsWith("✓ Did: type")) && lines.some((l) => l.startsWith("✕ You denied: click")));
check("actions ran in order", lines.findIndex((l) => l.includes("type")) < lines.findIndex((l) => l.includes("choose")) && lines.findIndex((l) => l.includes("choose")) < lines.findIndex((l) => l.includes("Save draft")));
await panel.screenshot({ path: path.join(OUT, "actions.png") });

// ---- Timers ----
await ask("SLOWQ take your time");
await panel.waitForFunction(() => /^Thinking… \d\.\ds$/.test(document.querySelector(".msg.assistant:last-child .status")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});
const live1 = await panel.textContent(".msg.assistant:last-child .status").catch(() => "");
await panel.waitForTimeout(1100);
const live2 = await panel.textContent(".msg.assistant:last-child .status").catch(() => "");
await panel.screenshot({ path: path.join(OUT, "timer-live.png") });
const chatLive = await panel.textContent("#sessionUsage");
check("chat total ticks during an answer", /^This chat: ⏱ /.test(chatLive));
check("thinking timer ticks", /^Thinking… \d\.\ds$/.test(live1) && parseFloat(live2.split(" ").pop()) > parseFloat(live1.split(" ").pop()));
await idle();
const stepLine = await panel.evaluate(() => [...document.querySelectorAll(".msg.assistant:last-child .tool")].map((t) => t.textContent).at(-1));
check("circling step shows its duration", /^Circling 1 thing on the page · (under 0\.1s|\d+\.\ds)$/.test(stepLine ?? ""));
const total = await panel.textContent(".msg.assistant:last-child .usage");
check("answer shows total time", /^⏱ \d+\.\ds · ↑/.test(total) && parseFloat(total.slice(2)) >= 2.4);
console.log("timers:", live1, "→", live2, "|", stepLine, "|", total);
// One clock for the whole chat: the sum of every answer's time, shown with the tokens.
const answerTimes = await panel.evaluate(() => [...document.querySelectorAll(".usage")].map((u) => parseFloat(u.textContent.slice(2)) || 0));
const chatLine = await panel.textContent("#sessionUsage");
const chatSecs = parseFloat(chatLine.match(/⏱ ([\d.]+)s/)?.[1] ?? "0");
const sum = answerTimes.reduce((a, b) => a + b, 0);
check("chat total time = sum of all answers", /^This chat: ⏱ [\d.]+s · [\d.]+k? tokens$/.test(chatLine) && Math.abs(chatSecs - sum) <= 0.2 * answerTimes.length + 0.2);
console.log("chat total:", chatLine, "answers:", answerTimes);
await panel.screenshot({ path: path.join(OUT, "timer-done.png") });

// ---- Rage arrows ----
await ask("CIRCLE where is save");
await idle();
await site.bringToFront();
await panel.click(".circle-ref");
await site.waitForTimeout(700);
const arrows = await site.evaluate(() => document.getElementById("__bc_highlight_root")?.shadowRoot.querySelectorAll(".arrow").length ?? 0);
check("① fires 3 rage arrows (setting)", arrows === 3);
await site.screenshot({ path: path.join(OUT, "rage-arrows.png") });
await site.waitForTimeout(2600);
check("arrows clean up", (await site.evaluate(() => document.getElementById("__bc_highlight_root").shadowRoot.querySelectorAll(".arrow").length)) === 0);
await site.evaluate(() => document.getElementById("__bc_highlight_root").shadowRoot.querySelector(".num").click());
await site.waitForTimeout(700);
check("on-page button fires arrows too", (await site.evaluate(() => document.getElementById("__bc_highlight_root").shadowRoot.querySelectorAll(".arrow").length)) === 3);

// ---- Slash commands ----
await panel.fill("#input", "");
await panel.type("#input", "/");
const menu = await panel.evaluate(() => [...document.querySelectorAll("#slashMenu b")].map((b) => b.textContent));
check("slash menu lists built-ins + custom", ["/why", "/curl", "/a11y", "/hello"].every((c) => menu.includes(c)));
await panel.type("#input", "cu");
await panel.press("#input", "Enter");
check("picking /curl expands the prompt", (await panel.inputValue("#input")).startsWith("Give me the most relevant network request"));
await panel.fill("#input", "/hello and more");
await panel.press("#input", "Enter");
await idle();
check("typed custom command expands on send", question(bodies.at(-1).messages).includes("Say HELLO-CMD\n\nand more"));

// ---- Right-click "Ask about this" (simulated: the background writes this) ----
await panel.evaluate((u) => chrome.storage.session.set({ askAbout: { kind: "selection", text: "Refunds take 30 days RIGHTCLICK-TOKEN", pageUrl: u, title: "Form Page", at: Date.now() } }), siteUrl);
await panel.waitForFunction(() => document.getElementById("attachments").textContent.includes("✂️"), null, { timeout: 5000 }).catch(() => {});
check("right-click selection attached", (await panel.textContent("#attachments")).includes("✂️"));
await ask("what does this mean");
await idle();
check("selection sent to the AI", JSON.stringify(bodies.at(-1).messages.at(-1)).includes("RIGHTCLICK-TOKEN") || JSON.stringify(bodies.at(-1).messages).includes("RIGHTCLICK-TOKEN"));
check("menus registered (permission granted)", await sw.evaluate(() => typeof chrome.contextMenus?.create === "function"));

// Menu titles follow the personality: "Ask Chanel about…"
await sw.evaluate(() => {
  self.__menus = [];
  const orig = chrome.contextMenus.create.bind(chrome.contextMenus);
  chrome.contextMenus.create = (opts, cb) => (self.__menus.push(opts.title), orig(opts, cb));
});
const setPersona = (personality, customName = "") =>
  panel.evaluate(async ([p, n]) => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, personality: p, customName: n } });
  }, [personality, customName]);
const menusNow = async (want) => (await until(() => sw.evaluate((w) => self.__menus.slice(-4).every((t) => t.includes(w)) && self.__menus.length >= 4, want)), sw.evaluate(() => self.__menus.slice(-4)));
await setPersona("chanel");
const chanelMenus = await menusNow("Chanel");
check("Chanel: right-click says Ask Chanel", chanelMenus.join("|") === "Ask Chanel about \u201c%s\u201d|Ask Chanel about this image|Ask Chanel about this link|Ask Chanel about this page");
await setPersona("custom", "Regina");
check("Custom: uses its name", (await menusNow("Regina")).every((t) => t.startsWith("Ask Regina about")));
await setPersona("default");
check("Default: back to Ask Copilot", (await menusNow("Copilot")).every((t) => t.startsWith("Ask Copilot about")));

// ---- New error after asking -> badge counts only the new one ----
await site.evaluate(() => console.error("later error"));
await until(async () => (await badge()) === "1");
check("badge counts only errors since last question", (await badge()) === "1");

// ---- 📋 Requests: copy as cURL / fetch, ask about one ----
await panel.click("#devRequests");
await panel.waitForSelector("#rqList li");
const rows = await panel.evaluate(() => [...document.querySelectorAll("#rqList li")].map((li) => li.innerText));
check("requests list shows captured requests", rows.some((r) => r.includes("/api/auth")) && rows.some((r) => r.includes("/api/fail") && r.includes("500")));
await panel.setViewportSize({ width: 520, height: 640 });
await panel.screenshot({ path: path.join(OUT, "requests.png") });
await panel.fill("#rqFilter", "api/auth");
await panel.click("#rqList li >> text=cURL");
let copied = await panel.evaluate(() => window.__copied.at(-1));
check("cURL copied, auth hidden by default", copied.includes("\ncurl '") && copied.includes("/api/auth?x=1") && copied.includes("<redacted>") && !copied.includes("SECRET-TOK") && /x-trace: t1/i.test(copied));
await panel.check("#rqSecrets");
await panel.click("#rqList li >> text=fetch");
copied = await panel.evaluate(() => window.__copied.at(-1));
check("fetch copied with auth when allowed", copied.startsWith("await fetch(") && copied.includes("Bearer SECRET-TOK"));
await panel.uncheck("#rqSecrets");
await panel.fill("#rqFilter", "");
await panel.check("#rqFailed");
check("failed-only filter", await panel.evaluate(() => [...document.querySelectorAll("#rqList li")].every((li) => li.innerText.includes("500") || li.innerText.includes("ERR"))));
await panel.click("#rqList li >> text=Ask");
check("Ask attaches the request + prefills", (await panel.textContent("#attachments")).includes("🌐") && (await panel.inputValue("#input")).startsWith("Why did this request fail"));
await panel.click("#attachments button"); // remove chip
await panel.fill("#input", "");

// ---- AI tools: request_as_code + run_audit ----
await ask("CURLQ make me a curl");
await idle();
check("request_as_code tool returns cURL (redacted)", toolResult("q2").includes("curl '") && toolResult("q2").includes("<redacted>") && !toolResult("q2").includes("SECRET-TOK"));
check("run_audit tool returns page weight report", toolResult("q3").includes("Page weight & speed") && toolResult("q3").includes("files"));

// ---- 🩺 Quick audits from the button ----
await panel.click("#auditBtn");
await panel.click("[data-audit=accessibility]");
await panel.waitForFunction(() => document.getElementById("attachments").textContent.includes("🩺"), null, { timeout: 5000 });
check("a11y audit attached + prompt prefilled", (await panel.textContent("#attachments")).includes("Accessibility ·") && (await panel.inputValue("#input")).startsWith("Explain these accessibility issues"));
await panel.press("#input", "Enter");
await idle();
const sent = JSON.stringify(bodies.at(-1).messages.at(-1));
check("a11y finds missing alt, label, contrast", sent.includes("Image without alt text") && sent.includes("Form field without a label") && sent.includes("Low text contrast") && sent.includes("FAINT-TOKEN"));
check("a11y findings have selectors", sent.includes("selector: `#nolabel`"));
await panel.click("#auditBtn");
await panel.click("[data-audit=performance]");
await panel.waitForFunction(() => document.getElementById("attachments").textContent.includes("Page weight"), null, { timeout: 5000 });
check("speed audit attached", (await panel.textContent("#attachments")).includes("🩺 Page weight & speed ·"));
await panel.click("#attachments button");
await panel.fill("#input", "");

// ---- Features defaults on; turning them all off removes them ----
const defaults = await panel.evaluate(() => ({ chip: !document.getElementById("actionsChip").hidden }));
check("features on by default (Actions chip visible)", defaults.chip && bodies[0].tools.some((t) => t.name === "page_action"));
await panel.click("#openSettings");
check("Features section: all checked by default", await panel.evaluate(() => ["featActions", "featArrows", "featContextMenu", "featSlash", "featBadge"].every((id) => document.getElementById(id).checked)));
for (const id of ["featActions", "featArrows", "featContextMenu", "featSlash", "featBadge", "featCurl", "featAudits", "featConsole"]) await panel.uncheck(`#${id}`);
check("rage arrow + slash settings hide with their feature", await panel.evaluate(() => document.getElementById("rageArrowsBox").hidden && document.getElementById("customCommandsBox").hidden));
await panel.click("#saveSettings");
await until(() => panel.evaluate(async () => (await chrome.storage.local.get("settings")).settings?.features?.actions === false));
check("Actions chip hidden + toggle off", await panel.evaluate(() => document.getElementById("actionsChip").hidden && !document.getElementById("useActions").checked));

await panel.fill("#input", "");
await panel.type("#input", "/");
check("slash menu off", await panel.evaluate(() => document.getElementById("slashMenu").hidden));
await panel.fill("#input", "/why CIRCLE");
await panel.press("#input", "Enter");
await idle();
const offBody = bodies.findLast((b) => question(b.messages).includes("/why CIRCLE"));
check("slash not expanded when off", !!offBody);
check("cURL + audit buttons and tools removed", await panel.evaluate(() => document.getElementById("devRequests").hidden && document.getElementById("auditWrap").hidden) && !!offBody && !offBody.tools.some((t) => t.name === "request_as_code" || t.name === "run_audit") && !JSON.stringify(offBody.system).includes("run_audit"));
check("page_action tool + prompt line removed", !!offBody && !offBody.tools.some((t) => t.name === "page_action") && !JSON.stringify(offBody.system).includes("page_action"));
await site.bringToFront();
await panel.click(".msg.assistant:last-child .circle-ref");
await site.waitForTimeout(700);
check("rage arrows off", (await site.evaluate(() => document.getElementById("__bc_highlight_root")?.shadowRoot.querySelectorAll(".arrow").length ?? 0)) === 0);

await site.evaluate(() => console.error("error while badge is off"));
await site.waitForTimeout(1500);
check("badge off", (await badge()) === "");

await panel.evaluate((u) => chrome.storage.session.set({ askAbout: { kind: "selection", text: "IGNORED-TOKEN", pageUrl: u, at: Date.now() } }), siteUrl);
await panel.waitForTimeout(800);
check("right-click intake off", !(await panel.textContent("#attachments")).includes("✂️"));

await ctx.close();
server.close();
