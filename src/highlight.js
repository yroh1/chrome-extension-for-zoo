// Lets Claude circle things on the user's page: numbered red ellipses that follow
// the elements as the page scrolls, until the user clears them or Claude draws new ones.

const lastDrawn = new Map(); // tabId -> items, so a circle can be redrawn after "Clear"

export async function highlight(tabId, items) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func: drawHighlights, args: [items] });
  lastDrawn.set(tabId, items);
  return result;
}

/** Brings the tab forward and scrolls to circle n (1-based), redrawing the circles if they were cleared. */
export async function focusCircle(tabId, n) {
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  const focus = async () => {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func: (i) => window.__bcHighlights?.focus(i) ?? null, args: [n] });
    return result;
  };
  let ok = await focus();
  if (ok === null && lastDrawn.has(tabId)) {
    await highlight(tabId, lastDrawn.get(tabId));
    ok = await focus();
  }
  return ok === true;
}

export async function clearHighlights(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, func: () => window.__bcHighlights?.clear() });
}

// ---- Runs inside the page. Must be self-contained. ----
function drawHighlights(items) {
  window.__bcHighlights?.clear();

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
  };

  function find(item) {
    if (item.selector) {
      let nodes;
      try {
        nodes = [...document.querySelectorAll(item.selector)];
      } catch (e) {
        return { error: `invalid selector (${e.message})` };
      }
      if (item.text) nodes = nodes.filter((n) => (n.innerText || n.value || "").toLowerCase().includes(item.text.toLowerCase()));
      const el = nodes.find(visible) ?? nodes[0];
      return el ? { el } : { error: "no element matches" };
    }
    if (item.text) {
      // Smallest visible element whose text contains the phrase; prefer interactive ones.
      const q = item.text.toLowerCase();
      const pref = "a,button,input,select,textarea,label,[role=button],[role=link],[role=tab],[role=menuitem],summary,h1,h2,h3,h4,h5,h6,th,td,li,img";
      const match = (n) => (n.innerText || n.value || n.alt || n.getAttribute("aria-label") || n.placeholder || "").toLowerCase().includes(q);
      let hits = [...document.querySelectorAll(pref)].filter((n) => visible(n) && match(n));
      if (!hits.length) hits = [...document.body.querySelectorAll("*")].filter((n) => visible(n) && match(n));
      if (!hits.length) return { error: "no visible element contains that text" };
      hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      return { el: hits[0] };
    }
    return { error: "give a selector or text" };
  }

  const root = document.createElement("div");
  root.id = "__bc_highlight_root";
  root.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
  const shadow = root.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>
    .ring { position: fixed; border: 3px solid #e11d48; border-radius: 50%; box-shadow: 0 0 0 3px rgb(225 29 72 / .18);
      animation: pop .45s ease-out, pulse 1.6s ease-in-out .45s 3; transition: opacity .2s; }
    .tag { position: fixed; display: flex; gap: 6px; align-items: center; max-width: 280px; background: #e11d48; color: #fff;
      font: 600 12px/1.3 system-ui, sans-serif; padding: 3px 9px 3px 3px; border-radius: 999px; box-shadow: 0 3px 10px rgb(0 0 0 / .25); }
    .tag b { display: inline-grid; place-items: center; min-width: 18px; height: 18px; border-radius: 50%; background: #fff; color: #e11d48; font-size: 11px; }
    .tag span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .clear { position: fixed; right: 14px; bottom: 14px; pointer-events: auto; cursor: pointer; border: 0; border-radius: 999px;
      background: #1f1e1c; color: #fff; font: 12px system-ui, sans-serif; padding: 6px 12px; box-shadow: 0 4px 14px rgb(0 0 0 / .3); }
    @keyframes pop { from { transform: scale(1.6); opacity: 0; } }
    @keyframes pulse { 50% { box-shadow: 0 0 0 9px rgb(225 29 72 / .12); } }
  </style>`;

  const marks = [];
  const report = [];
  items.slice(0, 12).forEach((item, i) => {
    const n = i + 1;
    const { el, error } = find(item);
    if (!el) {
      report.push(`${n}. NOT FOUND (${item.selector ?? ""} ${item.text ? `"${item.text}"` : ""}): ${error}`);
      return;
    }
    const ring = document.createElement("div");
    ring.className = "ring";
    const tag = document.createElement("div");
    tag.className = "tag";
    tag.innerHTML = "<b></b><span></span>";
    tag.querySelector("b").textContent = n;
    tag.querySelector("span").textContent = item.label || "";
    if (!item.label) tag.querySelector("span").remove();
    shadow.append(ring, tag);
    marks.push({ el, ring, tag, n });
    const t = (el.innerText || el.value || el.alt || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 60);
    report.push(`${n}. circled <${el.localName}>${t ? ` "${t}"` : ""}${visible(el) ? "" : " (element is hidden, so the circle isn't visible)"}`);
  });

  const clearBtn = document.createElement("button");
  clearBtn.className = "clear";
  clearBtn.textContent = "Clear highlights ✕";
  shadow.append(clearBtn);
  document.documentElement.append(root);

  let raf = 0;
  function place() {
    for (const { el, ring, tag } of marks) {
      const r = el.getBoundingClientRect();
      const show = r.width > 0 && r.height > 0 && el.isConnected;
      ring.style.opacity = tag.style.opacity = show ? "1" : "0";
      if (!show) continue;
      const padX = Math.min(40, r.width * 0.18) + 10;
      const padY = Math.min(30, r.height * 0.3) + 8;
      // Keep the ring on screen when the element hugs a viewport edge.
      const left = Math.max(2, r.left - padX), top = Math.max(2, r.top - padY);
      const right = Math.min(innerWidth - 2, r.right + padX), bottom = Math.min(innerHeight - 2, r.bottom + padY);
      Object.assign(ring.style, { left: `${left}px`, top: `${top}px`, width: `${Math.max(right - left, r.width)}px`, height: `${Math.max(bottom - top, r.height)}px` });
      Object.assign(tag.style, { left: `${Math.max(4, left)}px`, top: top > 26 ? `${top - 24}px` : `${Math.min(innerHeight - 26, bottom + 4)}px` });
    }
    raf = requestAnimationFrame(place);
  }
  const clear = () => {
    cancelAnimationFrame(raf);
    root.remove();
    delete window.__bcHighlights;
  };
  clearBtn.onclick = clear;
  const focus = (n) => {
    const m = marks.find((x) => x.n === n);
    if (!m) return false;
    m.el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    for (const node of [m.ring, m.tag]) {
      node.style.animation = "none";
      void node.offsetWidth; // restart the pop + pulse
      node.style.animation = "";
    }
    return true;
  };
  window.__bcHighlights = { clear, focus };

  marks[0]?.el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
  place();
  return report.join("\n") || "Nothing to circle.";
}
