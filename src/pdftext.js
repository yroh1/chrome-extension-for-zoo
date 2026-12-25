// Extracts text from a PDF (base64) with pdf.js, for providers that can't take
// PDF files directly. Runs fully inside the extension; the worker is bundled.
import * as pdfjs from "pdfjs-dist/build/pdf.min.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("pdf.worker.min.mjs");

const cache = new Map();

export async function pdfToText(base64, title = "PDF") {
  const key = `${base64.length}:${base64.slice(0, 64)}:${base64.slice(-64)}`;
  if (cache.has(key)) return cache.get(key);

  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false });
  const doc = await task.promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let text = "";
    let lastY = null;
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const y = item.transform[5];
      if (lastY !== null && Math.abs(y - lastY) > 2) text += "\n";
      text += item.str;
      lastY = y;
    }
    pages.push(`--- Page ${i} ---\n${text.trim()}`);
  }
  await task.destroy();
  const out = pages.join("\n\n").trim() || `(${title} has no extractable text; it may be a scanned image.)`;
  cache.set(key, out);
  return out;
}
