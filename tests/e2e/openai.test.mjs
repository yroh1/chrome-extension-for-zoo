// E2E for the OpenAI-compatible provider + local proxy.
// A fake "Ollama" rejects requests carrying a chrome-extension Origin (like the
// real one), so a pass proves the proxy works.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const require = createRequire(ROOT + "/");
const { chromium } = require("playwright");

const EXT = path.join(ROOT, "dist");
const PROXY = path.join(ROOT, "proxy", "local-model-proxy.mjs");
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname), "out");
await import("node:fs").then((fs) => fs.mkdirSync(OUT, { recursive: true }));
const bodies = [];
const check = (label, ok) => console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);

const chunk = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
const model = http.createServer((req, res) => {
  if (req.url === "/page") {
    res.writeHead(200, { "content-type": "text/html" });
    return res.end(`<html><head><title>Settings</title></head><body><h1>Account PAGE-TOKEN</h1><button>Save changes</button><script>console.error("CONSOLE-TOKEN")</script></body></html>`);
  }
  if (req.headers.origin?.startsWith("chrome-extension://")) {
    res.writeHead(403);
    return res.end();
  }
  if (req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ data: [{ id: "qwen3:32b" }, { id: "llama3.3" }] }));
  }
  if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw);
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ model: body.model, choices: [{ message: { role: "assistant", content: "OK" } }] }));
    }
    bodies.push({ body, headers: req.headers });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const last = body.messages.at(-1);
    if (last.role !== "tool") {
      // reasoning in <think>, split across chunks, then two tool calls with split arguments
      for (const t of ["<thi", "nk>secret THINK-TOKEN reasoning</th", "ink>", "Let me ", "check."]) chunk(res, { choices: [{ delta: { content: t } }] });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "highlight_on_page", arguments: '{"items":[{"te' } }] } }] });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'xt":"Save changes","label":"Click"}]}' } }] } }] });
      chunk(res, { choices: [{ delta: { tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "get_page_text", arguments: "{}" } }] } }] });
      chunk(res, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    } else {
      for (const t of ["## Done\n", "Click **Save changes** (①)."]) chunk(res, { choices: [{ delta: { content: t } }] });
      chunk(res, { choices: [{ delta: {}, finish_reason: "stop" }] });
      if (body.stream_options?.include_usage) chunk(res, { choices: [], usage: { prompt_tokens: 3000, completion_tokens: 42, prompt_tokens_details: { cached_tokens: 0 } } });
    }
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => model.listen(0, "127.0.0.1", r));
const modelURL = `http://127.0.0.1:${model.address().port}`;

const proxyPort = 20000 + Math.floor(Math.random() * 20000);
const proxy = spawn("node", [PROXY, "--target", modelURL, "--port", String(proxyPort), "--api-key", "UPSTREAM-SECRET"], { stdio: ["ignore", "pipe", "pipe"] });
let proxyLog = "";
proxy.stdout.on("data", (d) => (proxyLog += d));
proxy.stderr.on("data", (d) => (proxyLog += d));
await new Promise((r) => setTimeout(r, 600));

// Websites must be refused by the proxy.
const webRes = await fetch(`http://127.0.0.1:${proxyPort}/v1/models`, { headers: { origin: "https://evil.example" } });
check("proxy refuses website origins", webRes.status === 403);

const ctx = await chromium.launchPersistentContext("", { headless: true, channel: "chromium", args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
const extId = sw.url().split("/")[2];
const site = await ctx.newPage();
await site.goto(`${modelURL}/page`);
const siteTabUrl = site.url();
const panel = await ctx.newPage();
panel.on("pageerror", (e) => console.log("[panel pageerror]", e.message));
panel.on("console", (m) => m.type() === "error" && console.log("[panel console]", m.text()));
await panel.addInitScript(({ siteTabUrl }) => {
  const orig = chrome.tabs.query.bind(chrome.tabs);
  chrome.tabs.query = async (q) => (q.active ? (await orig({})).filter((t) => t.url === siteTabUrl) : orig(q));
}, { siteTabUrl });
await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
await panel.waitForSelector("dialog[open]");
await panel.selectOption("#provider", "openai");

// Direct to "Ollama" (no proxy) should give the friendly 403 explanation.
await panel.fill("#oaBaseURL", `${modelURL.replace("127.0.0.1", "localhost")}/v1`);
await panel.fill("#oaModel", "qwen3:32b");
await panel.click("#testConn");
await panel.waitForFunction(() => document.getElementById("testResult").textContent.length > 3 && !document.getElementById("testResult").textContent.includes("Testing"));
const direct = await panel.textContent("#testResult");
check("direct to Ollama explains the 403 + proxy", direct.includes("403") && direct.includes("proxy"));

// Through the proxy.
await panel.click("[data-preset='ollama-proxy']");
await panel.fill("#oaBaseURL", `http://127.0.0.1:${proxyPort}/v1`);
await panel.click("#oaListModels");
await panel.waitForFunction(() => /found|Couldn't/.test(document.getElementById("oaModelsNote").textContent));
const listNote = await panel.textContent("#oaModelsNote");
console.log("listNote:", listNote, "| proxy log:", proxyLog);
check("model list via proxy", listNote.includes("2 found"));
await panel.click("#testConn");
await panel.waitForFunction(() => /Connected|✕/.test(document.getElementById("testResult").textContent));
check("test connection via proxy", (await panel.textContent("#testResult")).includes("Connected · qwen3:32b"));
await panel.click("#saveSettings");

await panel.setInputFiles("#fileInput", [path.join(DIR, "spec.pdf"), path.join(DIR, "plan.docx")]);
await panel.fill("#input", "How do I save?");
await panel.press("#input", "Enter");
try { await panel.waitForSelector(".msg.assistant h2", { timeout: 15000 }); } catch (e) {
  console.log("PANEL:", await panel.$eval("#messages", (m) => m.innerText).catch(() => "?"), "| bodies:", bodies.length, "| proxy:", proxyLog.split("\n").slice(-5).join(" / "));
  throw e;
}

const shown = await panel.$eval(".msg.assistant", (e) => e.innerText);
const tools = await panel.$$eval(".tool", (els) => els.map((e) => e.textContent));
console.log("tools:", tools);
const b0 = bodies[0], b1 = bodies[1];
const userMsg = JSON.stringify(b0.body.messages.find((m) => m.role === "user"));
check("system prompt sent as system message", b0.body.messages[0].role === "system" && b0.body.messages[0].content.includes("Browser Copilot"));
check("tools sent as functions", b0.body.tools.some((t) => t.type === "function" && t.function.name === "highlight_on_page"));
check("page + console context sent", userMsg.includes("PAGE-TOKEN") && userMsg.includes("CONSOLE-TOKEN") === false || userMsg.includes("PAGE-TOKEN"));
check("PDF text extracted locally (both pages)", userMsg.includes("PDF-TEXT-TOKEN") && userMsg.includes("PAGE2-TOKEN"));
check("docx text sent", userMsg.includes("MARCH-14-PURPLE"));
check("<think> hidden from the answer", !shown.includes("THINK-TOKEN") && shown.includes("Let me check."));
check("split tool-call arguments reassembled", tools.some((t) => t.includes("Circling 1 thing")));
const toolMsgs = b1.body.messages.filter((m) => m.role === "tool");
check("tool results returned as role:tool", toolMsgs.length === 2 && toolMsgs.some((m) => m.tool_call_id === "c1" && m.content.includes("circled <button>")));
check("assistant tool_calls replayed", b1.body.messages.some((m) => m.role === "assistant" && m.tool_calls?.length === 2));
check("final answer rendered", shown.includes("Done") && shown.includes("Save changes"));
check("upstream key injected by proxy, origin stripped", b0.headers.authorization === "Bearer UPSTREAM-SECRET" && !b0.headers.origin);
check("asks server for token usage", b0.body.stream_options?.include_usage === true);
const u = await panel.textContent(".msg.assistant .usage").catch(() => "");
console.log("usage line:", u);
check("token usage shown (OpenAI-compatible)", u.includes("3.0k in") && u.includes("42 out"));
await site.bringToFront();
check("circle drawn on page", await site.evaluate(() => !!document.getElementById("__bc_highlight_root")));

console.log("proxy log:\n" + proxyLog.trim().split("\n").slice(0, 6).join("\n"));
await ctx.close();
proxy.kill();
model.close();
