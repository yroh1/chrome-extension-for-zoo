import * as devtools from "./devtools.js";
import * as folder from "./folder.js";
import { ask, friendlyError as claudeError, QUIET_TOOLS, testConnection, TOOL_LABELS } from "./claude.js";
import { askOpenAI, ProviderError, testOpenAI } from "./openai.js";
import { fileToBlock } from "./files.js";
import { renderMarkdown } from "./markdown.js";
import { circleOnPage } from "./mark.js";
import { focusCircle } from "./highlight.js";
import * as knowledge from "./knowledge.js";
import { PERSONALITIES, resolvePersonality } from "./personalities.js";
import { activeTab, canInspect, pageSnapshot, screenshot, snapshotText } from "./page.js";

const $ = (id) => document.getElementById(id);
const DEFAULTS = { apiKey: "", model: "claude-opus-5-5", effort: "medium", redact: true, baseURL: "", personality: "default", customName: "", customPersonality: "", gatewayMode: false, authMode: "x-api-key", extraHeaders: "",
  captureMode: "full", provider: "anthropic", oaBaseURL: "http://127.0.0.1:11435/v1", oaKey: "", oaModel: "", oaContextTokens: 32000, oaVision: false };

const friendlyError = (e) => (e instanceof ProviderError ? e.message : e?.name === "AbortError" ? "Stopped." : claudeError(e));
const isConfigured = (s) => (s.provider === "openai" ? !!(s.oaBaseURL && s.oaModel) : !!(s.apiKey || s.baseURL));

const PRESETS = {
  openai: { oaBaseURL: "https://api.openai.com/v1", oaContextTokens: 128000, oaVision: true },
  "ollama-proxy": { oaBaseURL: "http://127.0.0.1:11435/v1", oaKey: "", oaContextTokens: 32000 },
  ollama: { oaBaseURL: "http://127.0.0.1:11434/v1", oaKey: "", oaContextTokens: 32000 },
  lmstudio: { oaBaseURL: "http://127.0.0.1:1234/v1", oaKey: "", oaContextTokens: 32000 },
  vllm: { oaBaseURL: "http://127.0.0.1:8000/v1", oaContextTokens: 32000 },
};

let settings = { ...DEFAULTS };
let history = []; // Claude message history (append-only)
let pending = []; // attachments for the next message: { id, name, block?, error?, promise }
let busy = null; // AbortController while a request runs
let currentTab = null;
let session = { input: 0, cached: 0, output: 0 }; // token totals for this chat

const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
function renderSessionUsage() {
  const el = $("sessionUsage");
  const total = session.input + session.output;
  el.hidden = total === 0;
  el.textContent = `This chat: ${fmtTokens(total)} tokens`;
  el.title = `${session.input.toLocaleString()} input (${session.cached.toLocaleString()} from cache) · ${session.output.toLocaleString()} output`;
}

// ---------- settings ----------
async function loadSettings() {
  const stored = await chrome.storage.local.get(["settings", "toggles"]);
  settings = { ...DEFAULTS, ...stored.settings };
  const t = stored.toggles ?? {};
  $("usePage").checked = t.page ?? true;
  $("useShot").checked = t.shot ?? false;
  $("useDevtools").checked = t.devtools ?? false;
  $("sendAll").checked = t.sendAll ?? false;
}
function saveToggles() {
  chrome.storage.local.set({ toggles: { page: $("usePage").checked, shot: $("useShot").checked, devtools: $("useDevtools").checked, sendAll: $("sendAll").checked } });
}
function openSettings() {
  $("apiKey").value = settings.apiKey;
  $("model").value = settings.model;
  $("effort").value = settings.effort;
  $("redact").checked = settings.redact;
  $("baseURL").value = settings.baseURL;
  $("personality").value = settings.personality;
  $("customName").value = settings.customName;
  $("customPersonality").value = settings.customPersonality;
  $("customBox").hidden = settings.personality !== "custom";
  $("gatewayMode").checked = settings.gatewayMode;
  $("captureMode").value = settings.captureMode;
  $("provider").value = settings.provider;
  $("oaBaseURL").value = settings.oaBaseURL;
  $("oaKey").value = settings.oaKey;
  $("oaModel").value = settings.oaModel;
  $("oaContextTokens").value = settings.oaContextTokens;
  $("oaVision").checked = settings.oaVision;
  showProviderFields();
  $("authMode").value = settings.authMode;
  $("extraHeaders").value = settings.extraHeaders;
  $("testResult").textContent = "";
  $("settings").showModal();
}
$("settings").addEventListener("close", async () => {
  if ($("settings").returnValue !== "save") return;
  settings = {
    apiKey: $("apiKey").value.trim(),
    model: $("model").value.trim() || DEFAULTS.model,
    effort: $("effort").value,
    redact: $("redact").checked,
    baseURL: $("baseURL").value.trim(),
    personality: $("personality").value,
    customName: $("customName").value,
    customPersonality: $("customPersonality").value,
    captureMode: $("captureMode").value,
    ...connectionForm(),
  };
  await chrome.storage.local.set({ settings });
  if (devtools.getMode() !== settings.captureMode) {
    await devtools.setMode(settings.captureMode);
    await refreshTab();
  }
  applyPersona();
});
$("openSettings").onclick = openSettings;
function connectionForm() {
  return {
    apiKey: $("apiKey").value.trim(),
    model: $("model").value.trim() || DEFAULTS.model,
    baseURL: $("baseURL").value.trim(),
    gatewayMode: $("gatewayMode").checked,
    authMode: $("authMode").value,
    extraHeaders: $("extraHeaders").value,
    provider: $("provider").value,
    oaBaseURL: $("oaBaseURL").value.trim(),
    oaKey: $("oaKey").value.trim(),
    oaModel: $("oaModel").value.trim(),
    oaContextTokens: parseInt($("oaContextTokens").value, 10) || 32000,
    oaVision: $("oaVision").checked,
  };
}
function showProviderFields() {
  const oa = $("provider").value === "openai";
  $("oaBox").hidden = !oa;
  $("anthropicBox").hidden = oa;
  $("anthropicAdvanced").hidden = oa;
}
$("provider").onchange = showProviderFields;
for (const b of document.querySelectorAll("[data-preset]")) {
  b.onclick = () => {
    const p = PRESETS[b.dataset.preset];
    $("oaBaseURL").value = p.oaBaseURL;
    if ("oaKey" in p) $("oaKey").value = p.oaKey;
    $("oaContextTokens").value = p.oaContextTokens;
    if ("oaVision" in p) $("oaVision").checked = p.oaVision;
  };
}
$("oaListModels").onclick = async () => {
  const note = $("oaModelsNote");
  note.textContent = "Loading…";
  const f = connectionForm();
  try {
    const res = await fetch(f.oaBaseURL.replace(/\/+$/, "") + "/models", { headers: f.oaKey ? { authorization: `Bearer ${f.oaKey}` } : {} });
    if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 403 ? " (Ollama? use the local proxy)" : ""}`);
    const ids = ((await res.json()).data ?? []).map((m) => m.id).sort();
    $("oaModels").replaceChildren(...ids.map((id) => Object.assign(document.createElement("option"), { value: id })));
    note.textContent = ids.length ? `${ids.length} found; pick from the Model field's list.` : "Server returned no models.";
  } catch (e) {
    note.textContent = `Couldn't list models: ${e.message}`;
  }
};
$("testConn").onclick = async () => {
  const out = $("testResult");
  out.className = "test";
  out.textContent = "Testing…";
  try {
    const s = { ...settings, ...connectionForm() };
    out.textContent = "✓ " + (await (s.provider === "openai" ? testOpenAI(s) : testConnection(s)));
    out.classList.add("ok");
  } catch (e) {
    out.textContent = "✕ " + friendlyError(e);
    out.classList.add("bad");
  }
};
$("personality").replaceChildren(
  ...Object.entries(PERSONALITIES).map(([id, p]) => Object.assign(document.createElement("option"), { value: id, textContent: p.label })),
);
$("personality").onchange = () => ($("customBox").hidden = $("personality").value !== "custom");

const DEFAULT_ICON = { 16: "icons/16.png", 48: "icons/48.png", 128: "icons/128.png" };
const iconSet = (base) => ({ 16: `icons/${base}-16.png`, 32: `icons/${base}-32.png`, 48: `icons/${base}-48.png`, 128: `icons/${base}-128.png` });

function applyPersona() {
  const { name } = resolvePersonality(settings);
  const chanel = settings.personality === "chanel";
  // Personality icon: toolbar button, header avatar and the empty-chat screen.
  const icon = PERSONALITIES[settings.personality]?.icon;
  chrome.action.setIcon({ path: icon ? iconSet(icon) : DEFAULT_ICON }).catch(() => {});
  chrome.action.setTitle({ title: icon ? `${name} · Browser Copilot` : "Open Browser Copilot" }).catch(() => {});
  $("personaIcon").hidden = !icon;
  $("emptyIcon").hidden = !icon;
  if (icon) {
    $("personaIcon").src = `icons/${icon}-32.png`;
    $("emptyIcon").src = `icons/${icon}-128.png`;
    $("personaIcon").title = name;
  }
  document.title = name === "Copilot" ? "Browser Copilot" : `${name} · Browser Copilot`;
  $("input").placeholder = `Ask ${name === "Copilot" ? "anything" : name}… (Enter to send, Shift+Enter for newline)`;
  $("emptyTitle").textContent = chanel ? "Ugh. FINE. What do you want now?" : name === "Copilot" ? "Ask about this page" : `Ask ${name} about this page`;
  document.body.classList.toggle("theme-pink", chanel || settings.personality === "custom");
}

// ---------- current tab + DevTools capture ----------
async function refreshTab() {
  currentTab = await activeTab();
  if (!currentTab) return;
  $("tabTitle").textContent = currentTab.title || currentTab.url || "—";
  $("tabInfo").title = currentTab.url ?? "";
  $("tabIcon").src = currentTab.favIconUrl?.startsWith("http") ? currentTab.favIconUrl : "";
  if ($("useDevtools").checked && canInspect(currentTab.url)) {
    try {
      await devtools.attach(currentTab.id);
    } catch (e) {
      console.warn("attach failed", e);
    }
  }
  renderDevStats();
}

async function renderDevStats() {
  const on = $("useDevtools").checked;
  const tabId = currentTab?.id;
  const el = $("devStats");
  $("devBar").hidden = !on;
  if (!on || tabId == null) {
    el.textContent = "";
    return;
  }
  if (!canInspect(currentTab.url)) {
    el.textContent = "· n/a here";
    $("devNote").textContent = "Chrome doesn't allow inspecting this kind of page.";
    return;
  }
  const s = await devtools.stats(tabId);
  el.textContent = `· ${s.requests} req${s.errors ? ` · ${s.errors} err` : ""}`;
  el.classList.toggle("bad", s.errors > 0);
  const light = devtools.getMode() === "light";
  $("devNote").textContent = !devtools.isAttached(tabId)
    ? "Not attached (DevTools capture was cancelled)."
    : light
      ? "Light capture: console + fetch/XHR, no browser bar."
      : "Full capture: every request + browser errors (Chrome shows a debugging bar).";
}

$("useDevtools").addEventListener("change", async () => {
  saveToggles();
  if ($("useDevtools").checked) await refreshTab();
  else for (const t of await chrome.tabs.query({})) await devtools.detach(t.id);
  renderDevStats();
});
$("devReload").onclick = async () => {
  if (!currentTab) return;
  await devtools.clear(currentTab.id);
  await devtools.attach(currentTab.id).catch(() => {});
  chrome.tabs.reload(currentTab.id);
};
$("devClear").onclick = () => currentTab && devtools.clear(currentTab.id);
$("usePage").addEventListener("change", saveToggles);
$("sendAll").addEventListener("change", saveToggles);
$("useShot").addEventListener("change", saveToggles);

let statsTimer = null;
devtools.onChange((tabId) => {
  if (tabId !== currentTab?.id || statsTimer) return;
  statsTimer = setTimeout(() => {
    statsTimer = null;
    renderDevStats();
  }, 250);
});
// Light capture has no events to listen to; refresh the counts every 2 s.
setInterval(() => {
  if ($("useDevtools").checked && devtools.getMode() === "light" && !document.hidden) renderDevStats();
}, 2000);
chrome.tabs.onActivated.addListener(refreshTab);
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId === currentTab?.id && (info.title || info.url || info.favIconUrl || info.status === "complete")) refreshTab();
});
chrome.windows.onFocusChanged.addListener((w) => w !== chrome.windows.WINDOW_ID_NONE && refreshTab());

// ---------- linked local folder ----------
async function renderFolder() {
  const btn = $("folderBtn");
  const chip = $("folderChip");
  const name = folder.name();
  const ready = await folder.isReady();
  chip.classList.toggle("linked", !!name && ready);
  chip.classList.toggle("stale", !!name && !ready);
  $("folderUnlink").hidden = !name;
  btn.textContent = !name ? "📁 Link folder" : ready ? `📁 ${name}` : `📁 ${name} · Reconnect`;
  btn.title = !name ? "Link a local folder Claude can list and read" : ready ? "Claude can list, search and read files here (read-only). Click to change." : "Chrome needs your OK again to read this folder";
}
$("folderBtn").onclick = async () => {
  try {
    if (folder.name() && !(await folder.isReady())) await folder.reconnect();
    else await folder.pick();
  } catch (e) {
    if (e.name !== "AbortError") showError(`Couldn't link folder: ${e.message}`);
  }
  renderFolder();
};
$("folderUnlink").onclick = async () => {
  await folder.unlink();
  renderFolder();
};

// ---------- knowledge library ----------
async function renderKnowledge() {
  const list = await knowledge.all();
  const ok = list.filter((k) => k.status === "ok").length;
  $("knowledgeBtn").textContent = ok ? `📚 Knowledge · ${ok}` : "📚 Knowledge";
  $("knowledgeBtn").classList.toggle("has", ok > 0);
  const ul = $("kList");
  if (!list.length) {
    ul.innerHTML = `<li class="empty-k">No docs yet.</li>`;
    return;
  }
  ul.replaceChildren(
    ...list.map((k) => {
      const li = document.createElement("li");
      const meta = document.createElement("div");
      meta.className = "kmeta";
      const title = document.createElement("div");
      title.className = "ktitle";
      title.textContent = k.title;
      const url = document.createElement("div");
      url.className = "kurl";
      url.textContent = k.url;
      const status = document.createElement("div");
      if (k.status === "loading") (status.className = "kload"), (status.textContent = "Reading…");
      else if (k.status === "error") (status.className = "kerr"), (status.textContent = `Couldn't read it: ${k.error}`);
      else (status.className = "kurl"), (status.textContent = `${k.kind === "pdf" ? `PDF · ${Math.round((k.size ?? 0) / 1024)} KB` : `${Math.round(k.text.length / 1000)}k chars`} · updated ${new Date(k.fetchedAt).toLocaleDateString()}`);
      meta.append(title, url, status);
      const refresh = Object.assign(document.createElement("button"), { textContent: "↻", title: "Re-read now" });
      refresh.onclick = () => knowledge.refresh(k.id);
      const del = Object.assign(document.createElement("button"), { textContent: "✕", title: "Remove" });
      del.onclick = () => knowledge.remove(k.id);
      li.append(meta, refresh, del);
      return li;
    }),
  );
}
knowledge.onChange(renderKnowledge);
$("knowledgeBtn").onclick = () => {
  renderKnowledge();
  $("knowledge").showModal();
  $("kUrl").focus();
};
$("kClose").onclick = () => $("knowledge").close();
$("kForm").onsubmit = (e) => {
  e.preventDefault();
  const urls = $("kUrl").value.split(/[\s,]+/).filter(Boolean);
  $("kUrl").value = "";
  for (const u of urls) knowledge.add(u).catch((err) => showError(`Couldn't add ${u}: ${err.message}`));
};
$("kAddTab").onclick = async () => {
  const tab = await activeTab();
  if (tab?.url?.startsWith("http")) knowledge.add(tab.url);
};
$("kRefreshAll").onclick = async () => {
  for (const k of await knowledge.all()) knowledge.refresh(k.id);
};

// ---------- attachments ----------
function addFiles(files) {
  for (const file of files) {
    const item = { id: crypto.randomUUID(), name: file.name };
    item.promise = fileToBlock(file).then(
      (b) => (item.blocks = [b]),
      (e) => (item.error = e.message),
    );
    item.promise.finally(renderAttachments);
    pending.push(item);
  }
  renderAttachments();
}
function renderAttachments() {
  const box = $("attachments");
  box.replaceChildren(
    ...pending.map((p) => {
      const el = document.createElement("span");
      el.className = "file" + (p.blocks || p.error ? "" : " loading");
      el.title = p.error ?? p.name;
      const label = document.createElement("span");
      label.textContent = p.label ?? (p.error ? "⚠ " : "📄 ") + p.name;
      const x = document.createElement("button");
      x.textContent = "✕";
      x.title = "Remove";
      x.onclick = () => {
        pending = pending.filter((q) => q !== p);
        renderAttachments();
      };
      el.append(label, x);
      return el;
    }),
  );
}
$("attachBtn").onclick = () => $("fileInput").click();

// ✏️ Circle things on the page; the marks attach to the next message.
$("markBtn").onclick = async () => {
  await refreshTab();
  const tab = currentTab;
  if (!tab || !canInspect(tab.url)) return showError("Chrome doesn't allow drawing on this kind of page.");
  $("markBtn").disabled = true;
  try {
    await chrome.tabs.update(tab.id, { active: true });
    const mark = await circleOnPage(tab);
    if (mark) {
      pending.push({ id: crypto.randomUUID(), name: mark.label, label: mark.label, blocks: mark.blocks, promise: Promise.resolve() });
      renderAttachments();
      input.focus();
    }
  } catch (e) {
    showError(`Couldn't draw on this page: ${e.message}`);
  } finally {
    $("markBtn").disabled = false;
  }
};
$("fileInput").onchange = (e) => {
  addFiles(e.target.files);
  e.target.value = "";
};
let dragDepth = 0;
document.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  dragDepth++;
  $("drop").hidden = false;
});
document.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) $("drop").hidden = true;
});
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  $("drop").hidden = true;
  if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files);
});
document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files.map((f, i) => (f.name && f.name !== "image.png" ? f : new File([f], `pasted-${Date.now()}-${i}.png`, { type: f.type }))));
  }
});

// ---------- chat ----------
const input = $("input");
input.addEventListener("input", autosize);
function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 180) + "px";
}
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
$("send").onclick = () => (busy ? busy.abort() : send());
for (const b of document.querySelectorAll(".suggestions button")) {
  b.onclick = () => {
    input.value = b.textContent;
    send();
  };
}
$("newChat").onclick = () => {
  if (busy) busy.abort();
  history = [];
  session = { input: 0, cached: 0, output: 0 };
  renderSessionUsage();
  $("messages").replaceChildren($("empty"));
  $("empty").hidden = false;
};

function addMessage(role) {
  $("empty").hidden = true;
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  $("messages").append(el);
  return el;
}
function scrollDown(force) {
  const m = $("messages");
  if (force || m.scrollHeight - m.scrollTop - m.clientHeight < 120) m.scrollTop = m.scrollHeight;
}
function showError(text) {
  const el = addMessage("assistant");
  el.innerHTML = `<div class="error"></div>`;
  el.firstChild.textContent = text;
  scrollDown(true);
}
$("messages").addEventListener("click", async (e) => {
  const ref = e.target.closest(".circle-ref");
  if (ref) {
    e.preventDefault();
    const tabId = Number(ref.closest(".msg")?.dataset.tabId);
    if (!tabId) return;
    const ok = await focusCircle(tabId, Number(ref.dataset.n)).catch(() => false);
    ref.classList.toggle("missing", !ok);
    ref.title = ok ? "Show on the page" : "That circle isn't on the page anymore (the page changed or was closed)";
    return;
  }
  if (!e.target.classList.contains("copy")) return;
  navigator.clipboard.writeText(e.target.nextElementSibling.textContent);
  e.target.textContent = "Copied";
  setTimeout(() => (e.target.textContent = "Copy"), 1200);
});

async function buildContext(tab, used) {
  const parts = [];
  const blocks = [];
  const inspectable = tab && canInspect(tab.url);

  if (tab) parts.push(`Tab: ${tab.title ?? ""} <${tab.url ?? ""}>`);
  if (!inspectable && tab) parts.push("(This is a browser-internal page; its content and DevTools can't be read.)");

  if (inspectable && $("usePage").checked) {
    try {
      parts.push(snapshotText(await pageSnapshot(tab.id)));
      used.push("page");
    } catch (e) {
      parts.push(`(Couldn't read the page: ${e.message})`);
    }
  }
  if ($("useDevtools").checked && inspectable) {
    const sendAll = $("sendAll").checked;
    const s = sendAll ? await devtools.summary(tab.id, { redact: settings.redact }) : await devtools.headline(tab.id, { redact: settings.redact });
    parts.push(s ? `# DevTools capture\n${s}` : "# DevTools capture\nCapture is on, but nothing has been recorded for this tab yet (the user may need to reload the page or trigger the action).");
    used.push("devtools");
  } else {
    parts.push("(DevTools capture is off. If console or network data would help, tell the user to turn on the DevTools toggle.)");
  }
  if (inspectable && $("useShot").checked) {
    try {
      blocks.push(await screenshot(tab.windowId));
      used.push("screenshot");
    } catch (e) {
      parts.push(`(Screenshot failed: ${e.message})`);
    }
  }
  const kLine = await knowledge.contextLine();
  if (kLine) {
    parts.push(kLine);
    used.push("📚 knowledge");
  }
  if (folder.name()) {
    const ready = await folder.isReady();
    parts.push(
      ready
        ? `Linked local folder: "${folder.name()}". Use list_folder, search_files and read_file to explore it.`
        : `A local folder "${folder.name()}" is linked but needs the user to click Reconnect before you can read it.`,
    );
    if (ready) used.push(`📁 ${folder.name()}`);
  }
  return { text: `<browser_context>\n${parts.join("\n\n")}\n</browser_context>`, blocks };
}

async function send() {
  const question = input.value.trim();
  if (!question || busy) return;
  if (!isConfigured(settings)) {
    openSettings();
    return;
  }

  await Promise.all(pending.map((p) => p.promise));
  const failed = pending.filter((p) => p.error);
  if (failed.length) {
    showError(failed.map((f) => f.error).join("\n"));
    return;
  }
  const attachments = pending;
  pending = [];
  renderAttachments();
  input.value = "";
  autosize();

  await refreshTab();
  const tab = currentTab;
  const used = [];

  const userEl = addMessage("user");
  userEl.textContent = question;
  const meta = document.createElement("div");
  meta.className = "meta";
  userEl.append(meta);
  const out = addMessage("assistant");
  if (tab?.id) out.dataset.tabId = tab.id;
  const status = document.createElement("div");
  status.className = "status";
  status.textContent = "Reading the page…";
  out.append(status);
  scrollDown(true);

  busy = new AbortController();
  $("send").textContent = "■";
  $("send").classList.add("stop");
  $("send").title = "Stop";

  const mark = history.length;
  let text = "";
  let textEl = null;
  let turnUsage = null;
  let raf = 0;
  const paint = () => {
    raf = 0;
    if (!textEl) {
      textEl = document.createElement("div");
      out.insertBefore(textEl, status);
    }
    textEl.innerHTML = renderMarkdown(text);
    scrollDown();
  };

  try {
    const ctx = await buildContext(tab, used);
    meta.replaceChildren(
      ...[...attachments.map((a) => a.label ?? `📄 ${a.name}`), ...used].map((t) => {
        const s = document.createElement("span");
        s.textContent = t;
        return s;
      }),
    );
    const userContent = [...attachments.flatMap((a) => a.blocks), { type: "text", text: `${ctx.text}\n\n${question}` }, ...ctx.blocks];

    await (settings.provider === "openai" ? askOpenAI : ask)({
      settings,
      history,
      userContent,
      ctx: { tabId: tab?.id, redact: settings.redact },
      signal: busy.signal,
      callbacks: {
        onText: (d) => {
          text += d;
          if (!raf) raf = requestAnimationFrame(paint);
        },
        onStatus: (s) => {
          status.textContent = s;
          status.hidden = !s;
        },
        onUsage: (u) => (turnUsage = u),
        onToolCall: (name, inp) => {
          if (QUIET_TOOLS.has(name)) return; // context lookups stay behind the scenes
          // Start a new text segment after a tool call so steps read in order.
          if (text) {
            paint();
            textEl = null;
            text = "";
          }
          const t = document.createElement("div");
          t.className = "tool";
          t.textContent = TOOL_LABELS[name]?.(inp) ?? name;
          out.insertBefore(t, status);
          scrollDown();
        },
      },
    });
  } catch (e) {
    // Roll back the whole failed turn so the history stays a valid conversation.
    history.length = mark;
    const err = document.createElement("div");
    err.className = "error";
    err.textContent = friendlyError(e);
    out.append(err);
  } finally {
    if (raf) cancelAnimationFrame(raf);
    if (text) paint();
    status.remove();
    if (turnUsage) {
      const u = document.createElement("div");
      u.className = "usage";
      u.textContent = `↑ ${fmtTokens(turnUsage.input)} in${turnUsage.cached ? ` (${fmtTokens(turnUsage.cached)} cached)` : ""} · ↓ ${fmtTokens(turnUsage.output)} out`;
      u.title = `${turnUsage.input.toLocaleString()} input tokens, ${turnUsage.cached.toLocaleString()} read from cache, ${turnUsage.output.toLocaleString()} output tokens (all steps of this answer)`;
      out.append(u);
      session.input += turnUsage.input;
      session.cached += turnUsage.cached;
      session.output += turnUsage.output;
      renderSessionUsage();
    }
    busy = null;
    $("send").textContent = "➤";
    $("send").classList.remove("stop");
    $("send").title = "Send";
    scrollDown();
    input.focus();
  }
}

// ---------- boot ----------
(async () => {
  await loadSettings();
  await devtools.setMode(settings.captureMode);
  applyPersona();
  await folder.restore().catch(() => null);
  await renderFolder();
  await renderKnowledge();
  await refreshTab();
  if (!isConfigured(settings)) openSettings();
  input.focus();
})();
