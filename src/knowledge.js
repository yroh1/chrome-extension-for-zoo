// Knowledge library: doc URLs the user adds. Each page is fetched by the extension
// (so internal docs you're logged in to work too), converted to readable text and
// cached in chrome.storage.local. Nothing is fetched by anyone but this browser,
// so internal-only URLs in an air-gapped network work. Claude sees the list every message and uses the
// search_knowledge / read_knowledge tools to pull in what it needs.

const KEY = "knowledge";
const MAX_CHARS = 400000;
const listeners = new Set();

export function onChange(fn) {
  listeners.add(fn);
}
const notify = () => listeners.forEach((fn) => fn());

export async function all() {
  return (await chrome.storage.local.get(KEY))[KEY] ?? [];
}
async function save(list) {
  await chrome.storage.local.set({ [KEY]: list });
  notify();
}

// All read-modify-write changes go through this queue, so adding several URLs
// at once can't overwrite each other's entries.
let queue = Promise.resolve();
function mutate(fn) {
  const run = queue.then(async () => {
    const list = await all();
    const next = await fn(list);
    if (next) await save(next);
  });
  queue = run.catch(() => {});
  return run;
}

function normalizeUrl(raw) {
  let url = raw.trim();
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  const u = new URL(url);
  // GitHub file pages -> raw file, so we get the markdown itself.
  const gh = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u.pathname);
  if (u.hostname === "github.com" && gh) return `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}`;
  u.hash = "";
  return u.toString();
}

export async function add(rawUrl) {
  const url = normalizeUrl(rawUrl);
  let id;
  await mutate((list) => {
    const existing = list.find((k) => k.url === url);
    if (existing) {
      id = existing.id;
      return null;
    }
    id = `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    return [...list, { id, url, title: url, text: "", fetchedAt: 0, status: "loading" }];
  });
  return refresh(id);
}

export async function remove(id) {
  await mutate((list) => list.filter((k) => k.id !== id));
}

export async function refresh(id) {
  let entry;
  await mutate((list) => {
    entry = list.find((k) => k.id === id);
    if (!entry) return null;
    return list.map((k) => (k.id === id ? { ...k, status: "loading" } : k));
  });
  if (!entry) return;
  let update;
  try {
    update = { ...(await fetchDoc(entry.url)), status: "ok", error: "", fetchedAt: Date.now() };
  } catch (e) {
    update = { status: "error", error: String(e.message ?? e) };
  }
  await mutate((list) => list.map((k) => (k.id === id ? { ...k, ...update } : k)));
  return { ...entry, ...update };
}

async function fetchDoc(url) {
  const res = await fetch(url, { credentials: "include", redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("pdf") || /\.pdf($|\?)/i.test(url)) {
    // Downloaded here and sent inline, so it works for internal-only URLs.
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > 25 * 1024 * 1024) throw new Error("PDF is larger than 25 MB");
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { title: decodeURIComponent(new URL(url).pathname.split("/").pop()) || url, kind: "pdf", text: "", pdf: btoa(bin), size: bytes.length };
  }
  const body = await res.text();
  if (type.includes("html") || /^\s*<(!doctype|html)/i.test(body)) {
    const { title, text } = htmlToText(body, res.url || url);
    return { title, kind: "html", text: cap(text) };
  }
  const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || url);
  return { title: name, kind: "text", text: cap(body) };
}

const cap = (t) => (t.length > MAX_CHARS ? t.slice(0, MAX_CHARS) + "\n…[truncated]" : t);

// Readable-text extraction: keep headings, lists, code and tables; drop chrome.
function htmlToText(html, baseUrl) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const title = doc.querySelector("meta[property='og:title']")?.content || doc.title || baseUrl;
  doc.querySelectorAll("script,style,noscript,svg,iframe,nav,footer,header,aside,form,[role=navigation],[aria-hidden=true],.sidebar,.toc,#toc").forEach((n) => n.remove());
  const main = doc.querySelector("main, article, [role=main], .markdown-body, .content, #content") ?? doc.body;

  const out = [];
  const walk = (node) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) {
        const t = n.textContent.replace(/\s+/g, " ");
        if (t.trim()) out.push(t);
        continue;
      }
      if (n.nodeType !== 1) continue;
      const tag = n.localName;
      if (/^h[1-6]$/.test(tag)) out.push(`\n\n${"#".repeat(+tag[1])} ${n.textContent.trim().replace(/\s+/g, " ")}\n`);
      else if (tag === "pre") out.push(`\n\`\`\`\n${n.textContent.replace(/\n$/, "")}\n\`\`\`\n`);
      else if (tag === "code") out.push(`\`${n.textContent}\``);
      else if (tag === "li") {
        out.push("\n- ");
        walk(n);
      } else if (tag === "tr") {
        out.push("\n| " + [...n.children].map((c) => c.textContent.trim().replace(/\s+/g, " ")).join(" | ") + " |");
      } else if (tag === "br") out.push("\n");
      else if (tag === "a" && n.getAttribute("href") && !n.getAttribute("href").startsWith("#")) {
        const label = n.textContent.trim().replace(/\s+/g, " ");
        let href = n.getAttribute("href");
        try {
          href = new URL(href, baseUrl).toString();
        } catch {
          /* keep as is */
        }
        out.push(label ? `[${label}](${href})` : "");
      } else if (tag === "img") {
        if (n.alt) out.push(`[image: ${n.alt}]`);
      } else if (/^(p|div|section|article|table|ul|ol|blockquote|dl|dt|dd|figure|details|summary)$/.test(tag)) {
        out.push("\n");
        walk(n);
        out.push("\n");
      } else walk(n);
    }
  };
  walk(main);
  const text = out
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title: title.trim(), text };
}

// ---- used by Claude's tools ----

export async function contextLine() {
  const list = (await all()).filter((k) => k.status === "ok");
  if (!list.length) return "";
  return (
    `Knowledge library (docs the user added; use search_knowledge / read_knowledge when relevant):\n` +
    list.map((k) => `[${k.id}] ${k.title} <${k.url}>${k.kind === "pdf" ? " (PDF)" : ` (${Math.round(k.text.length / 1000)}k chars)`}`).join("\n")
  );
}

export async function search(query) {
  const q = query.toLowerCase();
  const words = q.split(/\s+/).filter((w) => w.length > 2);
  const hits = [];
  for (const k of await all()) {
    if (!k.text) continue;
    const paras = k.text.split(/\n{2,}/);
    let heading = "";
    for (const p of paras) {
      if (/^#{1,6} /.test(p)) heading = p.replace(/^#+ /, "");
      const lp = p.toLowerCase();
      const score = (lp.includes(q) ? 10 : 0) + words.filter((w) => lp.includes(w)).length;
      if (score >= Math.max(1, Math.ceil(words.length / 2))) hits.push({ score, k, heading, p });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  if (!hits.length) return `Nothing in the knowledge library matches "${query}". Try other words, or read_knowledge a whole doc.`;
  return hits
    .slice(0, 12)
    .map((h) => `[${h.k.id}] ${h.k.title}${h.heading ? ` › ${h.heading}` : ""}\n${h.p.slice(0, 900)}`)
    .join("\n\n---\n\n");
}

export async function read(id, offset = 0) {
  const k = (await all()).find((x) => x.id === id || x.url === id);
  if (!k) return [{ type: "text", text: `No knowledge entry ${id}.` }];
  if (k.kind === "pdf") return [{ type: "text", text: `${k.title} <${k.url}>` }, { type: "document", title: k.title, source: { type: "base64", media_type: "application/pdf", data: k.pdf } }];
  const CHUNK = 100000;
  const part = k.text.slice(offset, offset + CHUNK);
  const more = offset + CHUNK < k.text.length ? `\n\n…[more: call read_knowledge with offset ${offset + CHUNK}]` : "";
  return [{ type: "text", text: `# ${k.title}\nSource: ${k.url}\n\n${part}${more}` }];
}
