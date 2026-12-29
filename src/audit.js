// Quick audits that run inside the page in a moment, with no model call:
//  - accessibility: missing alt text and labels, unnamed buttons/links, low contrast,
//    heading order, page language/title, positive tabindex, duplicate ids
//  - performance: load timings, page weight, biggest and slowest files, render-blocking
//    files, oversized images, uncompressed text, DOM size
// Each finding carries a CSS selector so the AI can circle it.

export const AUDITS = { accessibility: "Accessibility", performance: "Page weight & speed" };

export async function runAudit(tabId, kind) {
  if (!AUDITS[kind]) throw new Error(`kind must be one of ${Object.keys(AUDITS).join(", ")}`);
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func: kind === "accessibility" ? a11yAudit : perfAudit });
  return result; // { summary, text, count }
}

// ---- Run inside the page. Must be self-contained. ----

function a11yAudit() {
  const cssPath = (el) => {
    if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`;
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement && parts.length < 5; n = n.parentElement) {
      if (n.id && document.querySelectorAll(`#${CSS.escape(n.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(n.id)}`);
        break;
      }
      const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.localName === n.localName) : [];
      parts.unshift(same.length > 1 ? `${n.localName}:nth-of-type(${same.indexOf(n) + 1})` : n.localName);
    }
    return parts.join(" > ");
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  };
  const short = (s) => (s || "").trim().replace(/\s+/g, " ").slice(0, 50);
  const name = (el) =>
    el.getAttribute("aria-label")?.trim() ||
    (el.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => document.getElementById(id)?.innerText).join(" ").trim() ||
    el.innerText?.trim() ||
    [...el.querySelectorAll("img[alt]")].map((i) => i.alt).join(" ").trim() ||
    el.title?.trim() ||
    (el.localName === "input" ? el.value : "");

  const findings = [];
  const add = (severity, rule, el, extra = "") => findings.push({ severity, rule, sel: el ? cssPath(el) : "", what: el ? `<${el.localName}>${short(el.innerText || el.alt || el.placeholder || el.getAttribute?.("src")?.split("/").pop()) ? ` "${short(el.innerText || el.alt || el.placeholder || el.getAttribute("src")?.split("/").pop())}"` : ""}` : "", extra });

  if (!document.documentElement.lang) add("serious", "Page has no language (<html lang>)", null);
  if (!document.title.trim()) add("serious", "Page has no <title>", null);

  for (const img of document.querySelectorAll("img"))
    if (!img.hasAttribute("alt") && img.getAttribute("role") !== "presentation" && img.getAttribute("aria-hidden") !== "true" && visible(img)) add("serious", "Image without alt text", img);

  for (const f of document.querySelectorAll("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea")) {
    if (!visible(f)) continue;
    const labelled = (f.id && document.querySelector(`label[for="${CSS.escape(f.id)}"]`)) || f.closest("label") || f.getAttribute("aria-label") || f.getAttribute("aria-labelledby") || f.title;
    if (!labelled) add("serious", f.placeholder ? "Form field labelled only by placeholder" : "Form field without a label", f);
  }

  for (const b of document.querySelectorAll("button, a[href], [role=button], [role=link], input[type=submit], input[type=button], input[type=image]"))
    if (visible(b) && !name(b) && !(b.localName === "input" && b.type === "image" && b.alt)) add("serious", b.localName === "a" || b.getAttribute("role") === "link" ? "Link with no accessible name" : "Button with no accessible name", b);

  // Text contrast (WCAG AA: 4.5:1, or 3:1 for large text).
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [r, g, b, a];
  };
  const lum = ([r, g, b]) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const bgOf = (el) => {
    let layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage !== "none") return null; // gradient/image: can't tell
      const c = parse(cs.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 1) break;
      }
    }
    let out = [255, 255, 255];
    for (const [r, g, b, a] of layers.reverse()) out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)];
    return out;
  };
  let scanned = 0;
  const lowContrast = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (scanned > 1500) break;
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (!visible(el)) continue;
    scanned++;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    const bg = bgOf(el);
    if (!fg || !bg) continue;
    const fgc = [fg[0] * fg[3] + bg[0] * (1 - fg[3]), fg[1] * fg[3] + bg[1] * (1 - fg[3]), fg[2] * fg[3] + bg[2] * (1 - fg[3])];
    const [L1, L2] = [lum(fgc), lum(bg)].sort((a, b) => b - a);
    const ratio = (L1 + 0.05) / (L2 + 0.05);
    const size = parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) lowContrast.push([ratio, el, large]);
  }
  lowContrast.sort((a, b) => a[0] - b[0]);
  for (const [ratio, el, large] of lowContrast) add(ratio < 3 ? "serious" : "moderate", "Low text contrast", el, `${ratio.toFixed(2)}:1, needs ${large ? "3" : "4.5"}:1`);

  const heads = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].filter(visible);
  if (!heads.some((h) => h.localName === "h1")) add("moderate", "No <h1> heading on the page", null);
  let prev = 0;
  for (const h of heads) {
    const lvl = Number(h.localName[1]);
    if (prev && lvl > prev + 1) add("moderate", "Heading level skipped", h, `h${prev} → h${lvl}`);
    prev = lvl;
  }
  for (const el of document.querySelectorAll("[tabindex]")) if (Number(el.getAttribute("tabindex")) > 0) add("moderate", "Positive tabindex (breaks keyboard order)", el, `tabindex=${el.getAttribute("tabindex")}`);
  const ids = new Map();
  for (const el of document.querySelectorAll("[id]")) ids.set(el.id, (ids.get(el.id) ?? 0) + 1);
  for (const [id, n] of ids) if (n > 1 && document.querySelector(`[for="${CSS.escape(id)}"], [aria-labelledby~="${CSS.escape(id)}"], [aria-describedby~="${CSS.escape(id)}"]`)) add("moderate", "Duplicate id used by a label/ARIA reference", null, `id="${id}" ×${n}`);

  // Group by rule, at most 10 examples each.
  const order = { serious: 0, moderate: 1 };
  const rules = new Map();
  for (const f of findings.sort((a, b) => order[a.severity] - order[b.severity])) {
    if (!rules.has(f.rule)) rules.set(f.rule, []);
    rules.get(f.rule).push(f);
  }
  const serious = findings.filter((f) => f.severity === "serious").length;
  let text = `# Accessibility audit of ${location.href}\n${findings.length} issue${findings.length === 1 ? "" : "s"} (${serious} serious, ${findings.length - serious} moderate). Automatic checks only: they can't judge reading order, focus visibility or whether alt text is meaningful.\n`;
  for (const [rule, list] of rules) {
    text += `\n## [${list[0].severity}] ${rule} (${list.length})\n`;
    for (const f of list.slice(0, 10)) text += `- ${f.what || "page"}${f.extra ? ` (${f.extra})` : ""}${f.sel ? ` · selector: \`${f.sel}\`` : ""}\n`;
    if (list.length > 10) text += `- …and ${list.length - 10} more\n`;
  }
  return { count: findings.length, summary: `${findings.length} issue${findings.length === 1 ? "" : "s"}`, text };
}

function perfAudit() {
  const kb = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
  const ms = (t) => `${Math.round(t)} ms`;
  const short = (u) => {
    try {
      const x = new URL(u);
      return (x.host === location.host ? "" : x.host) + (x.pathname.length > 60 ? x.pathname.slice(0, 57) + "…" : x.pathname);
    } catch {
      return u.slice(0, 70);
    }
  };
  const nav = performance.getEntriesByType("navigation")[0];
  const res = performance.getEntriesByType("resource");
  const size = (r) => r.transferSize || r.encodedBodySize || 0;
  const total = res.reduce((n, r) => n + size(r), 0) + (nav ? size(nav) : 0);
  const unknown = res.filter((r) => !size(r) && !r.responseStatus?.toString().startsWith("3")).length;
  const byType = {};
  for (const r of res) {
    const t = r.initiatorType || "other";
    byType[t] ??= { n: 0, b: 0 };
    byType[t].n++;
    byType[t].b += size(r);
  }
  const hosts = new Set(res.map((r) => new URL(r.name).host));
  hosts.delete(location.host);

  let text = `# Page weight & speed: ${location.href}\n`;
  if (nav) {
    text += `## Timings\n- Server response (TTFB): ${ms(nav.responseStart - nav.startTime)}\n- DOM ready: ${ms(nav.domContentLoadedEventEnd - nav.startTime)}\n- Fully loaded: ${nav.loadEventEnd ? ms(nav.loadEventEnd - nav.startTime) : "still loading"}\n`;
    const fcp = performance.getEntriesByName("first-contentful-paint")[0];
    if (fcp) text += `- First contentful paint: ${ms(fcp.startTime)}\n`;
    const lcp = performance.getEntriesByType("largest-contentful-paint").at?.(-1);
    if (lcp) text += `- Largest contentful paint: ${ms(lcp.startTime)}\n`;
  }
  text += `## Weight\n- ${res.length + 1} files, ${kb(total)} transferred${unknown ? ` (${unknown} cross-origin files don't report their size)` : ""}\n`;
  for (const [t, v] of Object.entries(byType).sort((a, b) => b[1].b - a[1].b)) text += `  - ${t}: ${v.n} file${v.n === 1 ? "" : "s"}, ${kb(v.b)}\n`;
  text += `- ${hosts.size} third-party host${hosts.size === 1 ? "" : "s"}${hosts.size ? `: ${[...hosts].slice(0, 8).join(", ")}${hosts.size > 8 ? "…" : ""}` : ""}\n`;

  const biggest = res.filter(size).sort((a, b) => size(b) - size(a)).slice(0, 8);
  if (biggest.length) text += `## Biggest files\n${biggest.map((r) => `- ${kb(size(r))} ${r.initiatorType} ${short(r.name)}`).join("\n")}\n`;
  const slowest = [...res].sort((a, b) => b.duration - a.duration).slice(0, 8);
  if (slowest.length) text += `## Slowest files\n${slowest.map((r) => `- ${ms(r.duration)} ${r.initiatorType} ${short(r.name)}`).join("\n")}\n`;
  const blocking = res.filter((r) => r.renderBlockingStatus === "blocking");
  if (blocking.length) text += `## Render-blocking files (${blocking.length})\n${blocking.slice(0, 8).map((r) => `- ${short(r.name)} (${ms(r.duration)})`).join("\n")}\n`;
  const uncompressed = res.filter((r) => /script|css|link|fetch|xmlhttprequest/.test(r.initiatorType) && r.encodedBodySize > 20480 && r.encodedBodySize === r.decodedBodySize);
  if (uncompressed.length) text += `## Not compressed (gzip/brotli would shrink these)\n${uncompressed.slice(0, 8).map((r) => `- ${kb(r.encodedBodySize)} ${short(r.name)}`).join("\n")}\n`;

  const dpr = devicePixelRatio || 1;
  const oversized = [...document.images]
    .filter((i) => i.complete && i.naturalWidth && i.getBoundingClientRect().width)
    .map((i) => {
      const r = i.getBoundingClientRect();
      return [(i.naturalWidth * i.naturalHeight) / (r.width * r.height * dpr * dpr), i, r];
    })
    .filter(([x]) => x > 4)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 6);
  if (oversized.length)
    text += `## Images much bigger than shown\n${oversized.map(([x, i, r]) => `- ${i.naturalWidth}×${i.naturalHeight} shown at ${Math.round(r.width)}×${Math.round(r.height)} (${x.toFixed(0)}× the pixels) ${short(i.currentSrc || i.src)}${i.id ? ` · selector: \`#${i.id}\`` : ""}`).join("\n")}\n`;

  const nodes = document.getElementsByTagName("*").length;
  let depth = 0;
  const walk = (el, d) => {
    if (d > depth) depth = d;
    if (d < 64) for (const c of el.children) walk(c, d + 1);
  };
  walk(document.documentElement, 1);
  text += `## DOM\n- ${nodes.toLocaleString()} elements, ${depth} levels deep${nodes > 1500 ? " (large: over 1,500 slows rendering)" : ""}\n`;
  text += `\n(Measured by the browser's Performance API for this page load. For failed requests and errors, use the DevTools data.)\n`;
  const issues = blocking.length + uncompressed.length + oversized.length + (nodes > 1500 ? 1 : 0);
  return { count: issues, summary: `${kb(total)}, ${res.length + 1} files${nav?.loadEventEnd ? `, loaded in ${(nav.loadEventEnd / 1000).toFixed(1)} s` : ""}`, text };
}
