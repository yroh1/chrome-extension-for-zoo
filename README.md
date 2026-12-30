# Browser Copilot

A Chrome extension: a side panel where you ask Claude about **the page you're on**, its **DevTools data** (Console + Network, like F12), **files you attach** (.md, .docx, .pptx, .pdf, images, text/code), and a **local folder** you link.

## Install (2 minutes)

1. Get `dist/` (unzip `browser-copilot.zip`, or build it: `npm install && npm run build`).
2. Open `chrome://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `dist` folder.
4. Pin the extension, click its icon (or press **Ctrl+Shift+Y** / **Cmd+Shift+Y**). The side panel opens.
5. Paste your Anthropic API key in Settings (get one at console.anthropic.com). It's stored only in this browser.

## Using it

| Toggle | What Claude gets |
|---|---|
| **Page** (on by default) | Title, URL, visible text, and whatever you've selected |
| **DevTools** | Console logs, errors and network requests for the tab. Two modes (⚙ Settings → DevTools capture): **Full** (default) uses Chrome's debugger, the same data the F12 DevTools panel shows: every request with real headers and cookies, plus browser-level errors like CORS details; Chrome shows a "started debugging this browser" bar while it's on. **Light** records from inside the page instead: console, uncaught errors, CSP blocks, fetch/XHR with headers and bodies, timing for everything else, and **no browser bar**. Click **Reload page to capture from start** to catch everything from page load. **Send all** (in the DevTools bar): off by default, so each message carries only a short headline (counts, failed requests, console errors) and the AI quietly pulls the details it needs; questions that don't involve DevTools cost almost nothing extra. Turn it on to send the full console and network data with every message (useful for small local models that don't fetch reliably). |
| **Screenshot** | An image of the visible part of the tab |
| **📁 Link folder** | Read-only access to a folder on your disk. Claude can list it, search file names and contents, and read files (text, code, .docx, .pptx, .pdf, images). After a browser restart, click **Reconnect** once. `node_modules`, `.git` etc. are skipped. |
| **📎 / drag & drop / paste** | Attach files to your next message |
| **📚 Knowledge** | Your doc library: add URLs (docs, API references, wikis, READMEs, specs, PDFs) or the current tab. Each page is read once and kept in your browser; ↻ re-reads it. Claude searches it when a question needs it and says which doc an answer came from. |
| **Claude circles things for you** | When an answer refers to something on the page ("click Save", "this field is the problem"), Claude circles it with a numbered red ring and label, scrolls to it, and refers to it as ① ② ③. Those numbers are links: click one to jump to that circle (it's redrawn if you cleared it). On the page, a bar in the bottom-right corner has a numbered button per circle: click one to scroll to it (a small ↑ or ↓ on the button means that circle is off screen), and **Clear highlights ✕** removes them all. Circles hide while their element is scrolled out of view. |
| **🖱 Actions** | Off by default. Turn it on and ask "fill in the form" or "open the Billing tab": the AI can click, type, choose dropdown options, press keys and scroll on the current tab. **You approve every action** on a card in the chat (the target gets a dashed blue outline on the page while you decide): **Allow**, **Allow all for this answer**, or **Deny**. Submitting forms, password fields, links to other sites and anything that looks like pay/delete/send are **always** asked, even after "Allow all". After each action it reports what changed (navigation, new requests, new errors), and it never acts on instructions written inside a web page. |
| **Rage arrows** | When you jump to a circle (① in the chat or a numbered button on the page), big red arrows fly in and slam into it. ⚙ Settings → **Rage arrows**: 0 (off) to 8. |
| **Right-click → Ask Copilot** | Right-click selected text, an image, a link or the page and choose **Ask Copilot about…**: the panel opens with it attached. The menu uses the personality's name, so with Chanel on it says **Ask Chanel about…** (and a Custom personality uses its own name). |
| **Slash commands** | Type `/` in the message box: `/why` (why is this broken), `/summarize`, `/curl` (request as cURL + fetch), `/a11y` (accessibility audit), `/speed` (page weight & speed audit), `/explain`, `/selector`. Add your own in ⚙ Settings, one per line: `/name: prompt`. |
| **Error badge** | With DevTools on, the toolbar icon shows a red count of new console errors and failed requests since your last question. |
| **📋 Copy as cURL / fetch** | With DevTools on, click **📋 Requests** in the DevTools bar: every captured request with its status, a URL filter and "Failed only". Each row has **cURL** and **fetch** (copies a ready-to-run command; Postman imports cURL via Import → Raw text) and **Ask** (attaches the request to your next question). Cookies and auth headers are left out of copies unless you tick **Include cookies & auth headers**. The AI can write these too (try `/curl`). |
| **⌨ Console & requests** | With **🖱 Actions** on, ask things like *"how many items are in the cart state?"*, *"retry that failed request"* or *"call /api/orders?page=2 with the same auth"*. The AI can **run JavaScript in the page** like the DevTools console (top-level `await` works; you get the value, what it logged and any error) and **send requests from the page** with its cookies, either new or by replaying a captured request with changes. Each one shows you the exact code or request and waits for **Allow**. A replay uses the real `Authorization` header, but you and the AI only see `<redacted>`. Code that sends requests or changes storage/cookies/location, and any POST/PUT/PATCH/DELETE or other-site request, always asks, even with *Allow all*. Running code works best with DevTools capture on **Full**; in **Light** mode, pages with a strict security policy block it, and the AI tells you to switch. |
| **🩺 Quick audits** | The 🩺 button next to ✏️ runs an instant check inside the page, with no AI call: **Accessibility** (missing alt text and labels, unnamed buttons/links, low contrast, heading order, page language/title) or **Page weight & speed** (load timings, total size, biggest/slowest files, render-blocking files, oversized images, uncompressed files, DOM size). The report attaches to your next message with a suggested question, so the AI explains it and circles the problems. Also `/a11y` and `/speed`. |
| **Turning features off** | ⚙ Settings → **Features**: page actions, rage arrows, the right-click menu, slash commands, the error badge, Copy as cURL, console & requests and quick audits each have a checkbox (all on by default). Unchecking one removes it completely: for example, with page actions off, the Actions toggle disappears and the AI isn't even given the ability to act. |
| **Timers** | While you wait, the status shows how long it's been ("Thinking… 3.2s"). Each step (circling, reading a file, running an audit…) shows how long it took when it finishes, and the line under each answer starts with the total time (⏱ 8.4s). |
| **Token usage** | Under each answer: tokens in (and how many came from cache) and out, across all of that answer's steps. Above the message box: the total for the current chat. |
| **✏️ Circle** | Draw on the page to point at things. Circle an area or click a single element; marks are numbered. Press **Done** (or Enter) and your next message carries a screenshot with the marks plus each marked element's text, selector, styles and HTML, so "why is this button grey?" is unambiguous. Esc cancels, Ctrl+Z undoes. |

**Personality** (⚙ Settings): Default, Chanel Oberlin (Scream Queens), Senior engineer, Friendly teacher, or Custom (your own name and description). Personalities change tone only; facts, code and error messages stay exact. Chanel and Custom personalities turn the panel pink.

Claude also has tools to dig deeper on its own, used behind the scenes (no extra lines in the chat): console entries filtered by level or text, network requests filtered by failure, URL or type, full request/response details for any captured request, search over captured traffic, CSS-selector DOM queries, re-reading the page, and the folder tools.

**Privacy:** `Authorization`, `Cookie`, `Set-Cookie` and similar headers are redacted before anything is sent (toggle in Settings). Data goes only to the Claude API, using your key.

## Other models: OpenAI, Qwen, Llama and other local models

⚙ Settings → **Provider → OpenAI-compatible** works with anything that speaks the OpenAI Chat Completions format: **OpenAI**, and models you run yourself (**Qwen**, Llama, Mistral, DeepSeek, …) through **Ollama, LM Studio, vLLM or llama.cpp**, plus hosted services and company gateways. Use the presets, then **Load models from server** and **Test connection**. Claude settings are kept, so you can switch back anytime, even mid-chat.

Everything works the same (page, DevTools, files, folder, knowledge, personalities, circling), with a few differences:

- **Tools** (circling, knowledge, folder, network details) need a model that's good at tool calling. OpenAI's models and larger Qwen models are; small local models often aren't.
- **Images/screenshots** only if you tick *This model can see images* and the model really can.
- **PDFs** are converted to text inside the extension (pdf.js), since these APIs don't take PDF files.
- **Context window:** set the model's limit. Long pages, DevTools data and old turns are trimmed to fit, so answers can miss things on big pages.
- Reasoning that models like Qwen put in `<think>…</think>` is hidden from the answer.

### Local models and the proxy (Ollama)

Ollama refuses requests from browser extensions by default (you'd see a 403). The easy fix is the included proxy: one file, no dependencies, needs only Node 18+.

```bash
node proxy/local-model-proxy.mjs
```

Then pick the **Ollama via proxy** preset (base URL `http://127.0.0.1:11435/v1`). The proxy:
- forwards to Ollama on `127.0.0.1:11434` (`--target` for LM Studio, vLLM or another machine, e.g. `--target http://gpu-box:8000`),
- only accepts requests from Chrome extensions; websites you visit are refused, so they can't use your model,
- listens on this machine only (`--host` to change, with care),
- can hold the upstream API key for you (`--api-key …`), so it never has to be stored in the browser,
- streams answers token by token, and stops the model when you press Stop.

Alternative without the proxy: start Ollama with `OLLAMA_ORIGINS="chrome-extension://*"` set, and use the **Ollama direct** preset.

**Fully air-gapped:** a local model plus the proxy means nothing leaves your machine or network at all, and no API key is needed.

### The "started debugging this browser" bar

Chrome shows that bar whenever an extension uses its debugger, and no extension permission can turn it off; it's a Chrome security feature. If the bar bothers you, switch to **Light** capture: it doesn't use the debugger, so the bar never appears. If you want **Full** capture without the bar, you can start Chrome with the `--silent-debugger-extension-api` command-line flag. That hides the bar for *every* extension, so only do it if you trust all of them.

## Air-gapped and locked-down networks

With Claude, the extension needs to reach *a* Claude endpoint; in a network without internet access, that means an internal gateway or proxy your organization runs in front of Claude. (Or use a local model, above.) The extension itself is built for that:

- **It contacts nothing but the endpoint you configure.** No CDNs, web fonts, analytics, telemetry or update checks; all code is bundled in the extension. (Pages and doc URLs *you* add are fetched by your own browser.)
- **⚙ Settings → Advanced:** set the **API base URL** to your gateway, choose how the key is sent (`x-api-key` or `Authorization: Bearer`), add any **extra headers** your gateway needs, and use **Test connection**.
- **Gateway compatibility mode** sends only the plain Messages API (no beta headers, refusal fallbacks or prompt caching) for gateways that reject anything else. Leave it off if your endpoint is the Anthropic API itself.
- **Model names** are free text, so use whatever ID your gateway exposes.
- **Knowledge library PDFs** are downloaded by your browser and sent inline, so internal-only URLs work.
- **Offline install:** copy the `dist/` folder (or the zip) to the machine and use *Load unpacked*. No npm, no Chrome Web Store needed. For managed fleets, pack it into a `.crx` (`chrome://extensions` → *Pack extension*) and deploy it with your Chrome enterprise policy.

If your network has no route to any Claude endpoint, the extension can't answer questions; it fails with a clear "couldn't reach the endpoint" message rather than sending data anywhere else.

## Architecture

```
src/
  manifest.json   MV3; permissions: sidePanel, debugger, scripting, tabs, storage
  background.js   opens the side panel on icon click
  sidepanel.*     the chat UI + controller (all logic runs in the panel page)
  audit.js        quick accessibility and page weight/speed audits (run in the page)
  requestcode.js  captured request -> cURL / fetch()
  actions.js      page actions (click/type/select/key/scroll) with per-action approval and risk checks
  devtools.js     DevTools capture: light (in-page) or full (chrome.debugger: Network, Runtime, Log)
  capture-main.js light capture script, runs inside pages from document_start
  page.js         page text / selection / DOM queries via chrome.scripting, screenshots
  files.js        attachments -> Claude content blocks (docx/pptx parsed with JSZip; PDFs/images native)
  highlight.js    Claude's numbered circles on the page (highlight_on_page tool)
  knowledge.js    knowledge library: fetch URL -> readable text -> chrome.storage; search/read tools
  mark.js         ✏️ draw-on-page overlay; marks -> screenshot + element details
  personalities.js  personality presets
  folder.js       linked folder via the File System Access API (handle kept in IndexedDB)
  claude.js       Claude API: streaming, tool loop, system prompt, tool definitions
  openai.js       OpenAI-compatible provider (OpenAI, Ollama, LM Studio, vLLM…), same tools
  pdftext.js      PDF -> text with pdf.js (for providers without PDF support)
proxy/
  local-model-proxy.mjs   zero-dependency local proxy for Ollama & other local servers
  markdown.js     safe Markdown renderer for answers
```

- **Model:** `claude-opus-5-5` with adaptive thinking, effort `medium` by default (change both in Settings). Server-side refusal fallbacks are on (`fallbacks: "default"`), so a declined request is retried on a fallback model instead of just stopping.
- Each question is sent with a fresh `<browser_context>` block; conversation history is kept so you can ask follow-ups. Prompt caching is on, so long conversations stay cheap.
- Limits: 500 requests / 500 console entries per tab; response bodies over 20k chars are truncated; page text over 150k chars is truncated (Claude can still use `query_dom`).
- Chrome doesn't let extensions read `chrome://` pages or the Chrome Web Store.
- Old binary `.doc` / `.ppt` aren't supported; save as `.docx` / `.pptx` / PDF.

## Develop

```bash
npm install
npm run watch     # rebuilds dist/ on change; click ↻ on chrome://extensions to reload
npm run zip       # builds browser-copilot.zip
```

### Tests

End-to-end tests load the built extension in headless Chromium (Playwright) against mock model servers, so no API key is needed:

```bash
npm run build
npm test
```

`npm test` runs four suites: the Claude flow, OpenAI-compatible models through the local proxy, the newer features (actions, rage arrows, slash commands, right-click, badge), and console & requests.
