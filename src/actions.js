// Page actions (click, type, select, press a key, scroll), each approved by the user.
// Flow: find the target in the page and decide whether it's risky -> show it to the
// user and wait for Allow / Deny -> do it -> report what changed (URL, new requests,
// new errors) so the answer stays grounded in what actually happened.
import * as devtools from "./devtools.js";

export const ACTIONS = ["click", "type", "select", "press_key", "scroll"];

let queue = Promise.resolve(); // actions run one at a time, in the order the model asked

/**
 * spec: { action, selector?, text?, value?, label? }
 * ctx:  { tabId, actions (toggle on?), approve(request) -> "allow" | "all" | "deny", allowAll? }
 */
export function runAction(spec, ctx) {
  const run = queue.then(() => doRun(spec, ctx));
  queue = run.catch(() => {});
  return run;
}

async function doRun(spec, ctx) {
  if (!ctx.actions) return "Page actions are turned off. Tell the user to turn on the 🖱 Actions toggle (above the chat) if they want you to do this, or explain the steps instead.";
  if (!ACTIONS.includes(spec.action)) throw new Error(`action must be one of ${ACTIONS.join(", ")}`);
  if (spec.action === "scroll" && !spec.selector && !spec.text && !["up", "down", "top", "bottom"].includes(spec.value))
    throw new Error('scroll needs a target (selector/text) or value "up", "down", "top" or "bottom"');
  if ((spec.action === "type" || spec.action === "select" || spec.action === "press_key") && typeof spec.value !== "string")
    throw new Error(`${spec.action} needs a value`);

  const needsTarget = spec.action !== "press_key" && !(spec.action === "scroll" && !spec.selector && !spec.text);
  let target = null;
  if (needsTarget || spec.selector || spec.text) {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: ctx.tabId }, func: resolveTarget, args: [spec] });
    if (result.error) return `Couldn't find the target: ${result.error}. Use query_dom to find a reliable selector, then try again.`;
    target = result;
  }
  const risk = riskOf(spec, target);
  const request = { ...spec, target, risk, summary: describe(spec, target) };

  let decision = ctx.allowAll && !risk ? "allow" : null;
  if (!decision) {
    if (target) await preview(ctx.tabId, true).catch(() => {});
    try {
      decision = await ctx.approve(request);
    } finally {
      await preview(ctx.tabId, false).catch(() => {});
    }
  }
  if (decision === "all") ctx.allowAll = true;
  if (decision !== "allow" && decision !== "all") {
    ctx.report?.("denied", request.summary);
    return `The user DENIED: ${request.summary}. Don't retry it or work around it; ask what they'd like instead.`;
  }

  const before = await snapshot(ctx.tabId);
  let outcome;
  try {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: ctx.tabId }, func: perform, args: [spec] });
    outcome = result;
  } catch (e) {
    // A click that navigates can tear down the page before the script returns.
    outcome = { ok: true, note: `page changed while acting (${e.message})` };
  }
  if (!outcome?.ok) {
    ctx.report?.("failed", `${request.summary}: ${outcome?.error ?? "unknown error"}`);
    return `Failed: ${request.summary}: ${outcome?.error ?? "unknown error"}`;
  }
  ctx.report?.("done", request.summary);
  await new Promise((r) => setTimeout(r, 800)); // let requests, errors and re-renders happen
  const after = await snapshot(ctx.tabId);

  const changes = [];
  if (after.url !== before.url) changes.push(`navigated to ${after.url}`);
  if (after.title !== before.title) changes.push(`title is now "${after.title}"`);
  if (after.stats && before.stats) {
    const req = after.stats.requests - before.stats.requests;
    const err = after.stats.errors - before.stats.errors;
    if (req > 0) changes.push(`${req} new network request${req === 1 ? "" : "s"}`);
    if (err > 0) changes.push(`${err} new error${err === 1 ? "" : "s"} or failed request${err === 1 ? "" : "s"} (check with get_console / list_network)`);
  }
  return `Done: ${request.summary}.${outcome.note ? ` (${outcome.note})` : ""} ${changes.length ? `After: ${changes.join("; ")}.` : "No navigation, new requests or errors seen."}${devtools.isAttached(ctx.tabId) ? "" : " (DevTools capture is off, so requests and errors weren't tracked.)"} Re-read the page (get_page_text / query_dom) if you need to see the result.`;
}

async function snapshot(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const stats = devtools.isAttached(tabId) ? await devtools.stats(tabId).catch(() => null) : null;
  return { url: tab?.url, title: tab?.title, stats };
}

/** Why an action needs the user's OK even when "Allow all" is on (null = routine). */
export function riskOf(spec, target) {
  if (target?.password) return "It touches a password field.";
  if (target?.otherSite) return `It opens another site (${target.otherSite}).`;
  if (target?.submits) return "It submits a form.";
  if (spec.action === "press_key" && /^enter$/i.test(spec.value ?? "") && (target?.inForm || !target)) return "Pressing Enter may submit a form.";
  const words = `${target?.desc ?? ""} ${spec.label ?? ""}`;
  const m = words.match(/\b(pay|payment|purchase|buy|checkout|place order|order now|delete|remove|erase|destroy|send|transfer|withdraw|confirm|publish|post|sign out|log ?out|unsubscribe|cancel (my )?(subscription|account))\b/i);
  if (m) return `It looks like a "${m[0]}" action.`;
  return null;
}

export function describe(spec, target) {
  const what = target ? target.desc : "";
  switch (spec.action) {
    case "click":
      return `click ${what}`;
    case "type":
      return `type "${target?.password ? "••••••" : truncate(spec.value, 80)}" into ${what}`;
    case "select":
      return `choose "${truncate(spec.value, 60)}" in ${what}`;
    case "press_key":
      return `press ${spec.value}${what ? ` in ${what}` : ""}`;
    case "scroll":
      return target ? `scroll to ${what}` : `scroll ${spec.value}`;
  }
  return spec.action;
}

const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Outline the target while the user decides (separate from Claude's numbered circles). */
async function preview(tabId, on) {
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [on],
    func: (on) => {
      document.getElementById("__bc_action_preview")?.remove();
      cancelAnimationFrame(window.__bcPreviewRaf);
      const el = document.querySelector("[data-bc-target]");
      if (!on || !el) return;
      const box = document.createElement("div");
      box.id = "__bc_action_preview";
      box.style.cssText =
        "position:fixed;pointer-events:none;z-index:2147483646;border:3px dashed #2563eb;border-radius:8px;box-shadow:0 0 0 4px rgb(37 99 235 / .2);transition:all .1s;";
      const tag = document.createElement("div");
      tag.textContent = "Waiting for your OK";
      tag.style.cssText = "position:absolute;left:-3px;top:-24px;background:#2563eb;color:#fff;font:600 11px system-ui,sans-serif;padding:3px 8px;border-radius:999px;white-space:nowrap;";
      box.append(tag);
      document.documentElement.append(box);
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
      const place = () => {
        const r = el.getBoundingClientRect();
        Object.assign(box.style, { left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 12}px`, height: `${r.height + 12}px` });
        window.__bcPreviewRaf = requestAnimationFrame(place);
      };
      place();
    },
  });
}

// ---- Run inside the page. Must be self-contained. ----

function resolveTarget(spec) {
  for (const n of document.querySelectorAll("[data-bc-target]")) n.removeAttribute("data-bc-target");
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
  };
  const textOf = (n) => (n.innerText || n.value || n.alt || n.getAttribute("aria-label") || n.placeholder || n.title || "").trim();
  let el = null;
  if (spec.selector) {
    let nodes;
    try {
      nodes = [...document.querySelectorAll(spec.selector)];
    } catch (e) {
      return { error: `invalid selector (${e.message})` };
    }
    if (spec.text) nodes = nodes.filter((n) => textOf(n).toLowerCase().includes(spec.text.toLowerCase()));
    el = nodes.find(visible) ?? nodes[0];
    if (!el) return { error: "no element matches that selector" };
  } else if (spec.text) {
    const q = spec.text.toLowerCase();
    const pref =
      spec.action === "type"
        ? "input:not([type=hidden]),textarea,[contenteditable=''],[contenteditable=true]"
        : spec.action === "select"
          ? "select"
          : "a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[onclick]";
    const labelled = (n) => {
      if (textOf(n).toLowerCase().includes(q)) return true;
      const lab = n.id && document.querySelector(`label[for="${CSS.escape(n.id)}"]`);
      return !!(lab && lab.innerText.toLowerCase().includes(q)) || !!n.closest("label")?.innerText.toLowerCase().includes(q);
    };
    let hits = [...document.querySelectorAll(pref)].filter((n) => visible(n) && labelled(n));
    if (!hits.length && spec.action !== "type" && spec.action !== "select")
      hits = [...document.body.querySelectorAll("*")].filter((n) => visible(n) && textOf(n).toLowerCase().includes(q));
    if (!hits.length) return { error: `no visible element matches "${spec.text}"` };
    const area = (n) => n.getBoundingClientRect().width * n.getBoundingClientRect().height;
    hits.sort((a, b) => area(a) - area(b));
    el = hits[0];
  }
  if (!el) return { error: "give a selector or text" };
  el.setAttribute("data-bc-target", "");

  // Name fields by their label, not their contents (a <select>'s text is every option).
  const field = /^(input|select|textarea)$/.test(el.localName) || el.isContentEditable;
  const labelText = () => {
    const lab = (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.closest("label");
    return el.getAttribute("aria-label") || lab?.innerText || el.placeholder || el.name || el.title || (el.id ? `#${el.id}` : "");
  };
  const t = (field ? labelText() : textOf(el)).replace(/\s+/g, " ").trim().slice(0, 60);
  const kind = el.localName === "input" ? `${el.type || "text"} field` : el.localName === "a" ? "link" : el.localName === "select" ? "dropdown" : el.localName;
  const form = el.closest("form");
  const isButton = el.localName === "button" || (el.localName === "input" && ["submit", "image"].includes(el.type));
  const submits = spec.action === "click" && !!form && isButton && (el.type === "submit" || el.type === "image" || !el.getAttribute("type"));
  let otherSite = null;
  const link = spec.action === "click" && el.closest("a[href]");
  if (link) {
    try {
      const u = new URL(link.href, location.href);
      if (u.origin !== location.origin && /^https?:$/.test(u.protocol)) otherSite = u.host;
    } catch {}
  }
  return {
    desc: `${t ? `"${t}" ` : ""}(${kind})`,
    password: el.localName === "input" && el.type === "password",
    inForm: !!form,
    submits,
    otherSite,
  };
}

function perform(spec) {
  const el = document.querySelector("[data-bc-target]");
  try {
    if (spec.action === "scroll" && !el) {
      const h = innerHeight * 0.8;
      if (spec.value === "down") scrollBy({ top: h, behavior: "smooth" });
      else if (spec.value === "up") scrollBy({ top: -h, behavior: "smooth" });
      else if (spec.value === "top") scrollTo({ top: 0, behavior: "smooth" });
      else scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
      return { ok: true };
    }
    if (spec.action === "press_key") {
      const target = el ?? document.activeElement ?? document.body;
      target.focus?.();
      const key = spec.value;
      const init = { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true };
      const ok = target.dispatchEvent(new KeyboardEvent("keydown", init));
      target.dispatchEvent(new KeyboardEvent("keyup", init));
      // Synthetic Enter doesn't submit forms by itself; do what the browser would.
      if (ok && key === "Enter" && target.form && target.localName === "input") target.form.requestSubmit();
      return { ok: true };
    }
    if (!el) return { ok: false, error: "the target disappeared" };
    el.scrollIntoView({ block: "center", inline: "nearest" });
    if (spec.action === "scroll") return { ok: true };
    if (spec.action === "click") {
      el.focus?.();
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      el.click();
      return { ok: true };
    }
    if (spec.action === "type") {
      el.focus();
      if (el.isContentEditable) {
        document.execCommand("selectAll");
        document.execCommand("insertText", false, spec.value);
        return { ok: true };
      }
      if (!("value" in el)) return { ok: false, error: "that element can't be typed into" };
      // Use the native setter so React/Vue/etc. see the change.
      const proto = el.localName === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, spec.value);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: spec.value, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (spec.action === "select") {
      if (el.localName !== "select") return { ok: false, error: "that element isn't a dropdown (<select>); click it and then click the option instead" };
      const v = spec.value.toLowerCase();
      const opt = [...el.options].find((o) => o.value.toLowerCase() === v || o.text.trim().toLowerCase() === v) ?? [...el.options].find((o) => o.text.toLowerCase().includes(v));
      if (!opt) return { ok: false, error: `no option "${spec.value}" (options: ${[...el.options].map((o) => o.text.trim()).slice(0, 20).join(", ")})` };
      el.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, note: `chose "${opt.text.trim()}"` };
    }
    return { ok: false, error: "unknown action" };
  } finally {
    el?.removeAttribute("data-bc-target");
  }
}
