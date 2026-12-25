// Turns attached files into Claude content blocks.
//   .md .txt .csv .json .html, code ...  -> text document
//   .docx                                -> text extracted from word/document.xml
//   .pptx                                -> text per slide (+ speaker notes)
//   .pdf                                 -> native PDF document block (Claude reads text and visuals)
//   .png .jpg .gif .webp                 -> image block
import JSZip from "jszip";

const TEXT_EXT = /\.(md|markdown|txt|csv|tsv|json|jsonl|xml|html?|css|js|jsx|ts|tsx|py|java|go|rs|rb|php|c|cc|cpp|h|hpp|cs|sh|ya?ml|toml|ini|log|sql|har)$/i;
const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

export async function fileToBlock(file) {
  const name = file.name;
  const ext = name.split(".").pop().toLowerCase();

  if (ext === "pdf") {
    return { type: "document", title: name, source: { type: "base64", media_type: "application/pdf", data: await toBase64(file) } };
  }
  if (IMAGE_TYPES[ext]) {
    return { type: "image", source: { type: "base64", media_type: IMAGE_TYPES[ext], data: await toBase64(file) } };
  }
  if (ext === "docx") return textDoc(name, await docxText(file));
  if (ext === "pptx") return textDoc(name, await pptxText(file));
  if (ext === "doc" || ext === "ppt") {
    throw new Error(`${name}: old binary .${ext} files aren't supported. Save it as .${ext}x (or PDF) and attach that.`);
  }
  if (TEXT_EXT.test(name) || file.type.startsWith("text/")) return textDoc(name, await file.text());
  throw new Error(`${name}: unsupported file type.`);
}

function textDoc(title, text) {
  return { type: "document", title, source: { type: "text", media_type: "text/plain", data: text || "(no text found)" } };
}

async function toBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function parseXml(xml) {
  return new DOMParser().parseFromString(xml, "application/xml");
}

// Word: walk paragraphs (w:p) and tables, keep headings as markdown.
async function docxText(file) {
  const zip = await JSZip.loadAsync(file);
  const main = zip.file("word/document.xml");
  if (!main) throw new Error(`${file.name}: not a valid .docx file.`);
  const doc = parseXml(await main.async("string"));
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const out = [];

  const paraText = (p) => {
    let t = "";
    for (const node of p.getElementsByTagNameNS(W, "*")) {
      if (node.localName === "t") t += node.textContent;
      else if (node.localName === "tab") t += "\t";
      else if (node.localName === "br") t += "\n";
    }
    return t;
  };

  const body = doc.getElementsByTagNameNS(W, "body")[0];
  for (const el of body?.children ?? []) {
    if (el.localName === "p") {
      const style = el.getElementsByTagNameNS(W, "pStyle")[0]?.getAttributeNS(W, "val") ?? "";
      const text = paraText(el);
      const level = /^Heading(\d)$/i.exec(style)?.[1] ?? (/^Title$/i.test(style) ? 1 : 0);
      const isList = el.getElementsByTagNameNS(W, "numPr").length > 0;
      out.push(level ? `${"#".repeat(level)} ${text}` : isList ? `- ${text}` : text);
    } else if (el.localName === "tbl") {
      for (const row of el.getElementsByTagNameNS(W, "tr")) {
        const cells = [...row.getElementsByTagNameNS(W, "tc")].map((c) => [...c.getElementsByTagNameNS(W, "p")].map(paraText).join(" "));
        out.push(`| ${cells.join(" | ")} |`);
      }
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

// PowerPoint: text of each slide in order, plus speaker notes.
async function pptxText(file) {
  const zip = await JSZip.loadAsync(file);
  const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
  const slideNum = (p) => Number(/(\d+)\.xml$/.exec(p)[1]);
  const slides = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p))
    .sort((a, b) => slideNum(a) - slideNum(b));
  if (!slides.length) throw new Error(`${file.name}: no slides found (is it a valid .pptx?).`);

  const textOf = (xml) =>
    [...parseXml(xml).getElementsByTagNameNS(A, "p")]
      .map((p) => [...p.getElementsByTagNameNS(A, "t")].map((t) => t.textContent).join(""))
      .filter((t) => t.trim())
      .join("\n");

  const out = [];
  for (const path of slides) {
    const n = slideNum(path);
    out.push(`--- Slide ${n} ---\n${textOf(await zip.file(path).async("string"))}`);
    const rels = zip.file(`ppt/slides/_rels/slide${n}.xml.rels`);
    const notesTarget = rels && /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/.exec(await rels.async("string"))?.[1];
    const notes = notesTarget && zip.file(`ppt/notesSlides/${notesTarget}`);
    if (notes) {
      const t = textOf(await notes.async("string")).replace(/^\d+$/m, "").trim();
      if (t) out.push(`[Speaker notes]\n${t}`);
    }
  }
  return out.join("\n\n");
}
