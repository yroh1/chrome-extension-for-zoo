// A local folder the user links once (File System Access API). Claude can list,
// search and read files in it through tools. Read-only: nothing is ever written.
// The handle is kept in IndexedDB; Chrome asks again for read access after a
// browser restart, which needs a click ("Reconnect").
import { fileToBlock } from "./files.js";

const DB = "browser-copilot";
const STORE = "handles";
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", "dist", "build", ".next", ".cache", ".idea", ".vscode"]);
const MAX_READ_CHARS = 200000;

let root = null; // FileSystemDirectoryHandle

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbOp(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

/** Restores the saved folder. Returns { name, needsPermission } or null. */
export async function restore() {
  const handle = await idbOp("readonly", (s) => s.get("folder"));
  if (!handle) return null;
  root = handle;
  const perm = await handle.queryPermission({ mode: "read" });
  return { name: handle.name, needsPermission: perm !== "granted" };
}

/** Must be called from a click handler. */
export async function reconnect() {
  if (!root) return false;
  return (await root.requestPermission({ mode: "read" })) === "granted";
}

/** Must be called from a click handler. */
export async function pick() {
  const handle = await window.showDirectoryPicker({ id: "browser-copilot", mode: "read" });
  root = handle;
  await idbOp("readwrite", (s) => s.put(handle, "folder"));
  return handle.name;
}

export async function unlink() {
  root = null;
  await idbOp("readwrite", (s) => s.delete("folder"));
}

export async function isReady() {
  return !!root && (await root.queryPermission({ mode: "read" })) === "granted";
}

export function name() {
  return root?.name ?? null;
}

// Resolves "a/b/c" inside the root. Rejects anything that tries to leave it.
async function resolve(path, kind) {
  const parts = normalize(path);
  let dir = root;
  const last = kind === "file" ? parts.pop() : null;
  for (const p of parts) dir = await dir.getDirectoryHandle(p);
  return kind === "file" ? dir.getFileHandle(last) : dir;
}

function normalize(path = "") {
  const parts = path.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".");
  if (parts.some((p) => p === "..")) throw new Error("Paths must stay inside the linked folder ('..' is not allowed).");
  return parts;
}

async function ensureReady() {
  if (!root) throw new Error("No local folder is linked. Ask the user to link one with the folder button.");
  if (!(await isReady())) throw new Error("The linked folder needs permission again. Ask the user to click 'Reconnect' on the folder chip.");
}

/** Tree listing, up to `depth` levels below `path`. */
export async function list(path = "", depth = 2) {
  await ensureReady();
  const start = await resolve(path, "dir");
  const lines = [];
  let count = 0;
  async function walk(dir, prefix, level) {
    const entries = [];
    for await (const [n, h] of dir.entries()) entries.push([n, h]);
    entries.sort((a, b) => (a[1].kind === b[1].kind ? a[0].localeCompare(b[0]) : a[1].kind === "directory" ? -1 : 1));
    for (const [n, h] of entries) {
      if (++count > 1000) return;
      if (h.kind === "directory") {
        const skipped = SKIP_DIRS.has(n);
        lines.push(`${prefix}${n}/${skipped ? "  (contents skipped)" : ""}`);
        if (!skipped && level < depth) await walk(h, prefix + "  ", level + 1);
      } else {
        const f = await h.getFile();
        lines.push(`${prefix}${n}  (${formatSize(f.size)})`);
      }
    }
  }
  await walk(start, "", 1);
  if (count > 1000) lines.push("…[listing stopped at 1000 entries; list a subfolder instead]");
  return `${root.name}/${normalize(path).join("/")}\n${lines.join("\n") || "(empty folder)"}`;
}

/**
 * Reads one file. Returns tool_result content: text for text-like files and
 * extracted .docx/.pptx text; a document/image block for PDFs and images.
 */
export async function read(path) {
  await ensureReady();
  const file = await (await resolve(path, "file")).getFile();
  const block = await fileToBlock(file);
  if (block.type === "document" && block.source.type === "text") {
    let text = block.source.data;
    if (text.length > MAX_READ_CHARS) text = text.slice(0, MAX_READ_CHARS) + `\n…[truncated at ${MAX_READ_CHARS} of ${text.length} chars]`;
    return [{ type: "text", text: `File: ${path}\n\n${text}` }];
  }
  return [{ type: "text", text: `File: ${path}` }, block];
}

/** Finds files whose name or (text) content contains `query`. */
export async function search(query, path = "") {
  await ensureReady();
  const q = query.toLowerCase();
  const hits = [];
  let scanned = 0;
  async function walk(dir, rel) {
    for await (const [n, h] of dir.entries()) {
      if (hits.length >= 50 || scanned > 5000) return;
      const p = rel ? `${rel}/${n}` : n;
      if (h.kind === "directory") {
        if (!SKIP_DIRS.has(n)) await walk(h, p);
        continue;
      }
      scanned++;
      if (n.toLowerCase().includes(q)) {
        hits.push(`${p}  (name match)`);
        continue;
      }
      const f = await h.getFile();
      if (f.size > 2_000_000 || !isPlainText(n)) continue;
      const text = await f.text();
      const idx = text.toLowerCase().indexOf(q);
      if (idx >= 0) {
        const line = text.slice(0, idx).split("\n").length;
        const snippet = text.slice(Math.max(0, idx - 80), idx + q.length + 80).replace(/\s+/g, " ");
        hits.push(`${p}:${line}  …${snippet}…`);
      }
    }
  }
  await walk(await resolve(path, "dir"), normalize(path).join("/"));
  return hits.length ? hits.join("\n") : `No file name or text content contains "${query}". (.docx/.pptx/.pdf contents aren't searched; read them directly.)`;
}

function isPlainText(n) {
  return /\.(md|markdown|txt|csv|tsv|json|jsonl|xml|html?|css|js|jsx|mjs|ts|tsx|py|java|go|rs|rb|php|c|cc|cpp|h|hpp|cs|sh|ya?ml|toml|ini|log|sql|env\.example|gitignore)$/i.test(n);
}

function formatSize(b) {
  return b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;
}
