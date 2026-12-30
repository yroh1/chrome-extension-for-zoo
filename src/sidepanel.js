import * as devtools from "./devtools.js";
import * as folder from "./folder.js";
import { ask, featureOn, FEATURE_DEFAULTS, friendlyError as claudeError, QUIET_TOOLS, testConnection, TOOL_LABELS } from "./claude.js";
import { askOpenAI, ProviderError, testOpenAI } from "./openai.js";
import { fileToBlock } from "./files.js";
import { renderMarkdown } from "./markdown.js";
import { circleOnPage } from "./mark.js";
import { focusCircle, setArrowCount } from "./highlight.js";
import * as knowledge from "./knowledge.js";
import { PERSONALITIES, resolvePersonality } from "./personalities.js";
import { activeTab, canInspect, pageSnapshot, screenshot, snapshotText } from "./page.js";
import { toCurl, toFetch } from "./requestcode.js";
import { AUDITS, runAudit } from "./audit.js";

const $ = (id) => document.getElementById(id);
const DEFAULTS = { apiKey: "", model: "claude-opus-5-5", effort: "medium", redact: true, baseURL: "", personality: "default", customName: "", customPersonality: "", gatewayMode: false, authMode: "x-api-key", extraHeaders: "",
  captureMode: "full", rageArrows: 1, customCommands: "", features: { ...FEATURE_DEFAULTS }, provider: "anthropic", oaBaseURL: "http://127.0.0.1:11435/v1", oaKey: "", oaModel: "", oaContextTokens: 32000, oaVision: false };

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
let session = { input: 0, cached: 0, output: 0, ms: 0 }; // token + time totals for this chat
let answerStarted = 0; // performance.now() of the answer in progress (0 = none)

const fmtTokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
function renderSessionUsage() {
  const el = $("sessionUsage");
  const total = session.input + session.output;
  const ms = session.ms + (answerStarted ? performance.now() - answerStarted : 0);
  el.hidden = total === 0 && ms === 0;
  el.textContent = `This chat: ⏱ ${fmtDur(ms)}${total ? ` · ${fmtTokens(total)} tokens` : ""}`;
  el.title = `Total time of all answers in this chat (thinking, steps and writing)${total ? ` · ${session.input.toLocaleString()} input (${session.cached.toLocaleString()} from cache) · ${session.output.toLocaleString()} output tokens` : ""}`;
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
  $("useActions").checked = t.actions ?? false;
  applyFeatures();
}

const FEATURE_BOXES = { actions: "featActions", arrows: "featArrows", contextMenu: "featContextMenu", slash: "featSlash", badge: "featBadge", curl: "featCurl", audits: "featAudits", console: "featConsole" };
/** Turns optional features on/off everywhere (⚙ Settings → Features). */
function applyFeatures() {
  const on = (n) => featureOn(settings, n);
  // The 🖱 Actions toggle covers page actions and console/requests.
  $("actionsChip").hidden = !on("actions") && !on("console");
  if (!on("actions") && !on("console")) $("useActions").checked = false;
  setArrowCount(on("arrows") ? settings.rageArrows : 0);
  if (!on("slash")) closeSlash?.();
  $("devRequests").hidden = !on("curl");
  $("auditWrap").hidden = !on("audits");
  if (!on("badge")) chrome.tabs.query({}).then((ts) => ts.forEach((t) => chrome.action.setBadgeText({ tabId: t.id, text: "" }).catch(() => {})));
  // The background script adds/removes the right-click menu when settings change.
}
function saveToggles() {
  chrome.storage.local.set({ toggles: { page: $("usePage").checked, shot: $("useShot").checked, devtools: $("useDevtools").checked, sendAll: $("sendAll").checked, actions: $("useActions").checked } });
}
function openSettings() {
  $("apiKey").value = settings.apiKey;
  $("model").value = settings.model;
  $("effort").value = settings.effort;
  $("rageArrows").value = String(settings.rageArrows);
  for (const [n, id] of Object.entries(FEATURE_BOXES)) $(id).checked = featureOn(settings, n);
  showFeatureFields();
  $("customCommands").value = settings.customCommands;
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
    rageArrows: Number($("rageArrows").value),
    features: Object.fromEntries(Object.entries(FEATURE_BOXES).map(([n, id]) => [n, $(id).checked])),
    customCommands: $("customCommands").value,
    ...connectionForm(),
  };
  await chrome.storage.local.set({ settings });
  applyFeatures();
  saveToggles();
  if (devtools.getMode() !== settings.captureMode) {
    await devtools.setMode(settings.captureMode);
    await refreshTab();
  }
  applyPersona();
});
$("openSettings").onclick = openSettings;
function showFeatureFields() {
  $("rageArrowsBox").hidden = !$("featArrows").checked;
  $("customCommandsBox").hidden = !$("featSlash").checked;
}
$("featArrows").onchange = $("featSlash").onchange = showFeatureFields;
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
  updateBadge(tabId, s);
  el.textContent = `· ${s.requests} req${s.errors ? ` · ${s.errors} err` : ""}`;
  el.classList.toggle("bad", s.errors > 0);
  const light = devtools.getMode() === "light";
  $("devNote").textContent = !devtools.isAttached(tabId)
    ? "Not attached (DevTools capture was cancelled)."
    : light
      ? "Light capture: console + fetch/XHR, no browser bar."
      : "Full capture: every request + browser errors (Chrome shows a debugging bar).";
}

// Toolbar badge: errors and failed requests that appeared since your last question.
const seenErrors = new Map(); // tabId -> error count at your last message
async function updateBadge(tabId, s) {
  if (!featureOn(settings, "badge")) return;
  s ??= await devtools.stats(tabId).catch(() => null);
  const fresh = s && $("useDevtools").checked ? s.errors - (seenErrors.get(tabId) ?? 0) : 0;
  chrome.action.setBadgeText({ tabId, text: fresh > 0 ? (fresh > 99 ? "99+" : String(fresh)) : "" }).catch(() => {});
  if (fresh > 0) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#e11d48" }).catch(() => {});
    chrome.action.setBadgeTextColor?.({ tabId, color: "#ffffff" })?.catch?.(() => {});
    chrome.action.setTitle({ tabId, title: `${fresh} new error${fresh === 1 ? "" : "s"} on this page · Browser Copilot` }).catch(() => {});
  }
}
async function markErrorsSeen(tabId) {
  const s = await devtools.stats(tabId).catch(() => null);
  seenErrors.set(tabId, s?.errors ?? 0);
  chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  chrome.action.setTitle({ tabId, title: document.title }).catch(() => {});
}

$("useDevtools").addEventListener("change", async () => {
  saveToggles();
  if ($("useDevtools").checked) await refreshTab();
  else
    for (const t of await chrome.tabs.query({})) {
      await devtools.detach(t.id);
      chrome.action.setBadgeText({ tabId: t.id, text: "" }).catch(() => {});
    }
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
$("useActions").addEventListener("change", saveToggles);
$("useShot").addEventListener("change", saveToggles);

let statsTimer = null;
const badgeTimers = new Map();
devtools.onChange((tabId) => {
  if (tabId !== currentTab?.id && !badgeTimers.has(tabId))
    badgeTimers.set(tabId, setTimeout(() => (badgeTimers.delete(tabId), updateBadge(tabId)), 500));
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

// ---------- 📋 captured requests: copy as cURL / fetch, or ask about one ----------
async function renderRequests() {
  const ul = $("rqList");
  if (!currentTab || !devtools.isAttached(currentTab.id)) {
    ul.innerHTML = `<li class="empty-k">Turn on DevTools capture (and reload the page) to see requests here.</li>`;
    return;
  }
  const q = $("rqFilter").value.toLowerCase();
  const failedOnly = $("rqFailed").checked;
  const list = (await devtools.requestsList(currentTab.id)).filter((r) => (!q || r.url.toLowerCase().includes(q)) && (!failedOnly || r.failed || r.status >= 400));
  if (!list.length) {
    ul.innerHTML = `<li class="empty-k">No requests${q || failedOnly ? " match" : " captured yet"}.</li>`;
    return;
  }
  ul.replaceChildren(
    ...list.slice(0, 300).map((r) => {
      const li = document.createElement("li");
      const st = document.createElement("span");
      st.className = "st" + (r.failed || r.status >= 400 ? " bad" : r.status ? "" : " na");
      st.textContent = r.failed ? "ERR" : r.status ?? "…";
      st.title = r.failed ? r.errorText ?? "failed" : `${r.status ?? "pending"}`;
      const m = Object.assign(document.createElement("span"), { className: "m", textContent: r.method });
      const u = Object.assign(document.createElement("span"), { className: "u", textContent: r.url.replace(/^https?:\/\//, ""), title: r.url });
      li.append(st, m, u);
      if (r.timingOnly) {
        li.append(Object.assign(document.createElement("small"), { textContent: "timing only", title: "Light capture only has timing for this request; switch to Full capture to copy it" }));
      } else {
        for (const [label, fmt] of [["cURL", toCurl], ["fetch", toFetch]]) {
          const b = Object.assign(document.createElement("button"), { textContent: label, title: `Copy as ${label}` });
          b.onclick = async () => {
            const full = await devtools.getRequest(currentTab.id, r.id);
            await navigator.clipboard.writeText(fmt(full, { redact: !$("rqSecrets").checked }));
            b.textContent = "Copied";
            $("rqNote").textContent = `Copied ${r.method} ${r.url.slice(0, 50)} as ${label}${$("rqSecrets").checked ? " (with cookies/auth)" : ""}.`;
            setTimeout(() => (b.textContent = label), 1200);
          };
          li.append(b);
        }
      }
      const ask = Object.assign(document.createElement("button"), { textContent: "Ask", title: "Attach this request to your next question" });
      ask.onclick = async () => {
        const detail = await devtools.requestDetail(currentTab.id, r.id, { redact: settings.redact });
        const label = `🌐 ${r.method} ${new URL(r.url).pathname.split("/").pop() || new URL(r.url).host}`;
        pending.push({ id: crypto.randomUUID(), name: label, label, blocks: [{ type: "text", text: `The user picked this captured request (id ${r.id}) to ask about:\n${detail}` }], promise: Promise.resolve() });
        renderAttachments();
        $("requests").close();
        if (!input.value.trim()) input.value = r.failed || r.status >= 400 ? "Why did this request fail, and how do I fix it?" : "Explain this request.";
        autosize();
        input.focus();
      };
      li.append(ask);
      return li;
    }),
  );
}
$("devRequests").onclick = async () => {
  $("rqNote").textContent = "";
  const { rqSecrets } = await chrome.storage.local.get("rqSecrets");
  $("rqSecrets").checked = !!rqSecrets;
  await renderRequests();
  $("requests").showModal();
  $("rqFilter").focus();
};
$("rqFilter").oninput = renderRequests;
$("rqFailed").onchange = renderRequests;
$("rqSecrets").onchange = () => chrome.storage.local.set({ rqSecrets: $("rqSecrets").checked });
$("rqClose").onclick = () => $("requests").close();

// ---------- 🩺 quick audits ----------
const AUDIT_PROMPTS = {
  accessibility: "Explain these accessibility issues, worst first, circle them on the page, and say how to fix each.",
  performance: "What makes this page slow or heavy? Go through the audit, worst problems first, with concrete fixes.",
};
$("auditBtn").onclick = (e) => {
  e.stopPropagation();
  $("auditMenu").hidden = !$("auditMenu").hidden;
};
document.addEventListener("click", () => ($("auditMenu").hidden = true));
for (const b of document.querySelectorAll("[data-audit]")) {
  b.onclick = async () => {
    $("auditMenu").hidden = true;
    await refreshTab();
    const tab = currentTab;
    if (!tab || !canInspect(tab.url)) return showError("Chrome doesn't allow auditing this kind of page.");
    const kind = b.dataset.audit;
    $("auditBtn").disabled = true;
    try {
      const res = await runAudit(tab.id, kind);
      const label = `🩺 ${AUDITS[kind]} · ${res.summary}`;
      pending.push({ id: crypto.randomUUID(), name: label, label, blocks: [{ type: "text", text: res.text }], promise: Promise.resolve() });
      renderAttachments();
      if (!input.value.trim()) input.value = AUDIT_PROMPTS[kind];
      autosize();
      input.focus();
    } catch (err) {
      showError(`Couldn't audit this page: ${err.message}`);
    } finally {
      $("auditBtn").disabled = false;
    }
  };
}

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

// ---------- slash commands ----------
const BUILTIN_COMMANDS = [
  ["why", "Why is this page broken? Look at the console errors and failed network requests, find the root cause, and tell me how to fix it."],
  ["summarize", "Summarize this page in a few short bullet points."],
  ["curl", "Give me the most relevant network request (or the one I name) as a cURL command and as a fetch() call."],
  ["a11y", "Run an accessibility audit of this page. Explain the worst problems first, circle them, and say how to fix each."],
  ["speed", "Run a page weight & speed audit. What makes this page slow or heavy? Worst problems first, with concrete fixes."],
  ["explain", "Explain the selected text, or the thing I circled, in simple terms."],
  ["selector", "Give me a stable CSS selector and a Playwright locator for the element I mean (circle it to confirm)."],
];
function commands() {
  const custom = (settings.customCommands || "")
    .split("\n")
    .map((l) => l.match(/^\s*\/?([\w-]+)\s*:\s*(.+)$/))
    .filter(Boolean)
    .map((m) => [m[1].toLowerCase(), m[2].trim()]);
  const names = new Set(custom.map(([n]) => n));
  return [...custom, ...BUILTIN_COMMANDS.filter(([n]) => !names.has(n))];
}
/** "/why the cart" -> the /why prompt + " the cart". Unknown commands are left alone. */
function expandSlash(q) {
  if (!featureOn(settings, "slash")) return q;
  const m = q.match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return q;
  const hit = commands().find(([n]) => n === m[1].toLowerCase());
  if (!hit) return q;
  return m[2] ? `${hit[1]}\n\n${m[2]}` : hit[1];
}
let slashIndex = 0;
let slashHits = [];
function closeSlash() {
  $("slashMenu").hidden = true;
  slashHits = [];
}
function renderSlash() {
  if (!featureOn(settings, "slash")) return closeSlash();
  const v = input.value;
  const m = v.match(/^\/([\w-]*)$/);
  if (!m) return closeSlash();
  slashHits = commands().filter(([n]) => n.startsWith(m[1].toLowerCase()));
  if (!slashHits.length) return closeSlash();
  slashIndex = Math.min(slashIndex, slashHits.length - 1);
  $("slashMenu").replaceChildren(
    ...slashHits.map(([n, p], i) => {
      const d = document.createElement("div");
      d.className = i === slashIndex ? "on" : "";
      d.setAttribute("role", "option");
      d.innerHTML = "<b></b><span></span>";
      d.firstChild.textContent = `/${n}`;
      d.lastChild.textContent = p;
      d.title = p;
      d.onmousedown = (e) => {
        e.preventDefault();
        pickSlash(i);
      };
      return d;
    }),
  );
  $("slashMenu").hidden = false;
}
function pickSlash(i) {
  const hit = slashHits[i];
  if (!hit) return;
  input.value = hit[1];
  closeSlash();
  autosize();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// ---------- right-click "Ask Copilot/Chanel/… about this" ----------
async function takeAskAbout() {
  if (!featureOn(settings, "contextMenu")) return;
  const { askAbout: a } = await chrome.storage.session.get("askAbout");
  if (!a || Date.now() - a.at > 60000) return;
  await chrome.storage.session.remove("askAbout");
  const where = a.pageUrl ? ` (from ${a.title ? `"${a.title}" ` : ""}<${a.pageUrl}>)` : "";
  const textItem = (label, text) => {
    pending.push({ id: crypto.randomUUID(), name: label, label, blocks: [{ type: "text", text }], promise: Promise.resolve() });
  };
  if (a.kind === "selection") {
    textItem(`✂️ "${a.text.length > 30 ? a.text.slice(0, 29) + "…" : a.text}"`, `The user right-clicked this selected text${where} and wants to ask about it:\n"""\n${a.text.slice(0, 20000)}\n"""`);
  } else if (a.kind === "image" && a.srcUrl) {
    const item = { id: crypto.randomUUID(), name: "image", label: "🖼 image" };
    item.promise = (async () => {
      try {
        const res = await fetch(a.srcUrl);
        const blob = await res.blob();
        if (!res.ok || !blob.type.startsWith("image/")) throw new Error();
        const ext = blob.type.split("/")[1]?.replace("jpeg", "jpg").replace(/\+.*/, "") || "png";
        item.blocks = [await fileToBlock(new File([blob], `image.${ext}`, { type: blob.type })), { type: "text", text: `The user right-clicked this image${where}: ${a.srcUrl}` }];
      } catch {
        item.blocks = [{ type: "text", text: `The user right-clicked an image${where}. Its URL is ${a.srcUrl} (it couldn't be downloaded to show you).` }];
      }
    })().finally(renderAttachments);
    pending.push(item);
  } else if (a.kind === "link" && a.linkUrl) {
    textItem("🔗 link", `The user right-clicked this link${where}: ${a.linkText ? `"${a.linkText}" ` : ""}<${a.linkUrl}>`);
  } else {
    $("usePage").checked = true;
    saveToggles();
  }
  renderAttachments();
  input.focus();
}
chrome.storage.session.onChanged.addListener((c) => c.askAbout?.newValue && takeAskAbout());

// ---------- chat ----------
const input = $("input");
input.addEventListener("input", () => {
  autosize();
  slashIndex = 0;
  renderSlash();
});
input.addEventListener("blur", () => setTimeout(closeSlash, 100));
function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 180) + "px";
}
input.addEventListener("keydown", (e) => {
  if (slashHits.length && !$("slashMenu").hidden) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      slashIndex = (slashIndex + (e.key === "ArrowDown" ? 1 : -1) + slashHits.length) % slashHits.length;
      return renderSlash();
    }
    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      e.preventDefault();
      return pickSlash(slashIndex);
    }
    if (e.key === "Escape") return closeSlash();
  }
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
  session = { input: 0, cached: 0, output: 0, ms: 0 };
  answerStarted = 0;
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

// ---------- timers: "Thinking… 3.2s", "Circling 2 things… 1.1s", total per answer ----------
function fmtDur(ms) {
  const s = ms / 1000;
  if (s < 0.1) return "under 0.1s";
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
}
/** Sets a status/step line's text and (re)starts its live timer. */
function setTimed(el, label) {
  el.dataset.label = label;
  el.dataset.since = String(performance.now());
  el.textContent = label;
}
/** Stops a step's timer and leaves its final duration on the line. */
function stopTimed(el, ok = true) {
  if (!el.dataset.since) return;
  const ms = performance.now() - Number(el.dataset.since);
  delete el.dataset.since;
  el.textContent = `${el.dataset.label} · ${fmtDur(ms)}`;
  el.title = `Took ${(ms / 1000).toFixed(2)} s`;
  if (!ok) el.classList.add("failed");
}
setInterval(() => {
  const now = performance.now();
  for (const el of document.querySelectorAll("[data-since]")) {
    const ms = now - Number(el.dataset.since);
    if (ms >= 500) el.textContent = `${el.dataset.label} ${fmtDur(ms)}`;
  }
  if (answerStarted) renderSessionUsage(); // the chat total ticks while an answer runs
}, 100);

/** Shows an Allow / Deny card for a page action and waits for the user. */
function askApproval(out, status, req, signal) {
  return new Promise((resolve) => {
    const card = document.createElement("div");
    card.className = "approval";
    const what = document.createElement("div");
    what.className = "what";
    what.textContent = `${req.icon ?? "🖱"} ${req.summary.charAt(0).toUpperCase()}${req.summary.slice(1)}`;
    card.append(what);
    if (req.code) {
      const pre = document.createElement("pre");
      pre.className = "code";
      pre.textContent = req.code;
      card.append(pre);
    }
    if (req.label) {
      const why = document.createElement("div");
      why.className = "why";
      why.textContent = req.label;
      card.append(why);
    }
    if (req.risk) {
      const risk = document.createElement("div");
      risk.className = "risk";
      risk.textContent = `⚠ ${req.risk} Always asked, even with "Allow all".`;
      card.append(risk);
    }
    const btns = document.createElement("div");
    btns.className = "btns";
    const done = (d) => {
      card.remove();
      setTimed(status, "Thinking…");
      signal.removeEventListener("abort", onAbort);
      resolve(d);
    };
    const onAbort = () => done("deny");
    signal.addEventListener("abort", onAbort);
    const mk = (label, cls, d) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.className = cls;
      b.onclick = () => done(d);
      btns.append(b);
      return b;
    };
    mk("Allow", "allow", "allow");
    if (!req.risk) mk("Allow all for this answer", "", "all");
    mk("Deny", "deny", "deny");
    card.append(btns);
    setTimed(status, "Waiting for your OK…");
    out.insertBefore(card, status);
    scrollDown(true);
    btns.firstChild.focus();
  });
}

async function send() {
  let question = input.value.trim();
  closeSlash();
  question = expandSlash(question);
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
  if (tab?.id != null) markErrorsSeen(tab.id);

  const userEl = addMessage("user");
  userEl.textContent = question;
  const meta = document.createElement("div");
  meta.className = "meta";
  userEl.append(meta);
  const out = addMessage("assistant");
  if (tab?.id) out.dataset.tabId = tab.id;
  const status = document.createElement("div");
  status.className = "status";
  setTimed(status, "Reading the page…");
  const started = performance.now();
  answerStarted = started;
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
      ctx: {
        tabId: tab?.id,
        redact: settings.redact,
        actions: $("useActions").checked && (featureOn(settings, "actions") || featureOn(settings, "console")),
        actionsFeature: featureOn(settings, "actions"),
        consoleFeature: featureOn(settings, "console"),
        allowAll: false,
        approve: (req) => askApproval(out, status, req, busy.signal),
        report: (kind, summary) => {
          if (text) {
            paint();
            textEl = null;
            text = "";
          }
          const t = document.createElement("div");
          t.className = `tool ${kind === "done" ? "done" : "denied"}`;
          t.textContent = kind === "done" ? `✓ Did: ${summary}` : kind === "denied" ? `✕ You denied: ${summary}` : `⚠ Couldn't: ${summary}`;
          out.insertBefore(t, status);
          scrollDown();
        },
      },
      signal: busy.signal,
      callbacks: {
        onText: (d) => {
          text += d;
          if (!raf) raf = requestAnimationFrame(paint);
        },
        onStatus: (s) => {
          // Each new step restarts the timer; it stops while the answer streams in.
          if (s) setTimed(status, s);
          else delete status.dataset.since;
          status.hidden = !s;
        },
        onUsage: (u) => (turnUsage = u),
        onToolCall: (name, inp) => {
          if (QUIET_TOOLS.has(name) || name === "page_action") return; // lookups stay quiet; actions get their own card
          // Start a new text segment after a tool call so steps read in order.
          if (text) {
            paint();
            textEl = null;
            text = "";
          }
          const t = document.createElement("div");
          t.className = "tool";
          setTimed(t, `${TOOL_LABELS[name]?.(inp) ?? name}…`);
          out.insertBefore(t, status);
          scrollDown();
          return (ok) => {
            t.dataset.label = t.dataset.label.replace(/…$/, "");
            stopTimed(t, ok);
          };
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
    // Steps still running (e.g. the answer was stopped) end their timers here.
    for (const el of out.querySelectorAll("[data-since]")) stopTimed(el);
    const took = performance.now() - started;
    session.ms += took;
    answerStarted = 0;
    renderSessionUsage();
    const u = document.createElement("div");
    u.className = "usage";
    u.textContent = `⏱ ${fmtDur(took)}`;
    u.title = `This answer took ${(took / 1000).toFixed(1)} s in total`;
    out.append(u);
    if (turnUsage) {
      u.textContent += ` · ↑ ${fmtTokens(turnUsage.input)} in${turnUsage.cached ? ` (${fmtTokens(turnUsage.cached)} cached)` : ""} · ↓ ${fmtTokens(turnUsage.output)} out`;
      u.title += ` · ${turnUsage.input.toLocaleString()} input tokens, ${turnUsage.cached.toLocaleString()} read from cache, ${turnUsage.output.toLocaleString()} output tokens (all steps of this answer)`;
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
  takeAskAbout();
})();
