// "Circle on page": the user draws red marks over the current tab. Claude gets a
// screenshot with the marks plus a description of the element under each mark
// (tag, text, selector, HTML), so "this button" in a question is unambiguous.

export async function circleOnPage(tab) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: overlay });
  if (!result) return null; // cancelled

  // Toolbar is hidden now; the marks are still on screen. Capture, then clean up.
  await new Promise((r) => setTimeout(r, 60));
  let image = null;
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 85 });
    image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: dataUrl.split(",")[1] } };
  } catch (e) {
    console.warn("capture failed", e);
  }
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => document.getElementById("__bc_mark_root")?.remove() });

  const text =
    `The user circled ${result.marks.length} thing(s) on the page (${result.url}). ` +
    `Numbers match the red marks in the screenshot; when they say "this" or "that", they mean these.\n\n` +
    result.marks.map((m) => `### Mark ${m.n}\n${m.description}`).join("\n\n");

  return {
    label: `✏️ ${result.marks.length} mark${result.marks.length > 1 ? "s" : ""}`,
    blocks: [...(image ? [image] : []), { type: "text", text }],
  };
}

// ---- Runs inside the page. Must be self-contained (no outside references). ----
function overlay() {
  document.getElementById("__bc_mark_root")?.remove();

  return new Promise((resolve) => {
    const root = document.createElement("div");
    root.id = "__bc_mark_root";
    root.style.cssText = "position:fixed;inset:0;z-index:2147483647;";
    const shadow = root.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; cursor: crosshair; touch-action: none; }
        .bar { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); display: flex; gap: 6px; align-items: center;
          background: #1f1e1c; color: #fff; font: 13px system-ui, sans-serif; padding: 6px 8px 6px 14px; border-radius: 999px;
          box-shadow: 0 6px 24px rgb(0 0 0 / .3); user-select: none; }
        .bar span { margin-right: 6px; opacity: .85; }
        button { font: inherit; border: 0; border-radius: 999px; padding: 4px 12px; cursor: pointer; background: #3a3835; color: #fff; }
        button.done { background: #e11d48; }
        button:disabled { opacity: .4; cursor: default; }
      </style>
      <canvas></canvas>
      <div class="bar">
        <span>Circle what you mean · click to mark one element</span>
        <button class="undo" title="Ctrl+Z">Undo</button>
        <button class="cancel" title="Esc">Cancel</button>
        <button class="done" title="Enter" disabled>Done</button>
      </div>`;
    document.documentElement.append(root);

    const canvas = shadow.querySelector("canvas");
    const bar = shadow.querySelector(".bar");
    const doneBtn = shadow.querySelector(".done");
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const strokes = [];
    let current = null;

    function resize() {
      canvas.width = innerWidth * dpr;
      canvas.height = innerHeight * dpr;
      redraw();
    }
    function bbox(pts) {
      const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
      return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
    }
    function redraw() {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      ctx.lineCap = ctx.lineJoin = "round";
      [...strokes, current].filter(Boolean).forEach((pts, i) => {
        ctx.strokeStyle = "#e11d48";
        ctx.fillStyle = "#e11d48";
        ctx.lineWidth = 4;
        if (pts.length < 3 || isClick(pts)) {
          ctx.beginPath();
          ctx.arc(pts[0].x, pts[0].y, 14, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          ctx.beginPath();
          pts.forEach((p, j) => (j ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
          ctx.stroke();
        }
        if (pts === current) return;
        const b = bbox(pts);
        const lx = Math.max(12, b.left - 6), ly = Math.max(12, b.top - 6);
        ctx.beginPath();
        ctx.arc(lx, ly, 11, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#fff";
        ctx.font = "bold 13px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(i + 1), lx, ly + 0.5);
      });
      doneBtn.disabled = strokes.length === 0;
    }
    function isClick(pts) {
      const b = bbox(pts);
      return b.right - b.left < 8 && b.bottom - b.top < 8;
    }

    canvas.addEventListener("pointerdown", (e) => {
      canvas.setPointerCapture(e.pointerId);
      current = [{ x: e.clientX, y: e.clientY }];
      redraw();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!current) return;
      current.push({ x: e.clientX, y: e.clientY });
      redraw();
    });
    canvas.addEventListener("pointerup", () => {
      if (current) strokes.push(current);
      current = null;
      redraw();
    });

    // Finds the element a mark points at: start under the mark's center (or the
    // click point) and climb while the parent still fits inside the mark.
    function elementFor(pts) {
      const click = isClick(pts);
      const b = bbox(pts);
      const cx = click ? pts[0].x : (b.left + b.right) / 2;
      const cy = click ? pts[0].y : (b.top + b.bottom) / 2;
      root.style.display = "none";
      let el = document.elementFromPoint(cx, cy);
      if (!click && el) {
        const pad = 0.25 * Math.max(b.right - b.left, b.bottom - b.top) + 12;
        const fits = (r) => r.left >= b.left - pad && r.right <= b.right + pad && r.top >= b.top - pad && r.bottom <= b.bottom + pad;
        while (el.parentElement && el.parentElement !== document.body && fits(el.parentElement.getBoundingClientRect())) el = el.parentElement;
      }
      // Also note interactive things inside a larger circle.
      const inside = [];
      if (!click) {
        for (const c of document.querySelectorAll("a,button,input,select,textarea,img,[role=button],[onclick],label,h1,h2,h3,h4")) {
          const r = c.getBoundingClientRect();
          if (r.width && r.height && r.left >= b.left - 4 && r.right <= b.right + 4 && r.top >= b.top - 4 && r.bottom <= b.bottom + 4 && c !== el) inside.push(c);
          if (inside.length >= 8) break;
        }
      }
      root.style.display = "";
      return { el, inside };
    }
    function selectorFor(el) {
      const parts = [];
      while (el && el.nodeType === 1 && el !== document.documentElement && parts.length < 6) {
        if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) {
          parts.unshift(`#${el.id}`);
          break;
        }
        let s = el.localName;
        const cls = [...el.classList].filter((c) => /^[A-Za-z][\w-]*$/.test(c)).slice(0, 2);
        if (cls.length) s += "." + cls.join(".");
        const sibs = el.parentElement ? [...el.parentElement.children].filter((x) => x.localName === el.localName) : [];
        if (sibs.length > 1) s += `:nth-of-type(${sibs.indexOf(el) + 1})`;
        parts.unshift(s);
        el = el.parentElement;
      }
      return parts.join(" > ");
    }
    function short(el) {
      const t = (el.innerText || el.value || el.alt || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 80);
      return `<${el.localName}${el.id ? "#" + el.id : ""}> ${t ? `"${t}"` : ""} (${selectorFor(el)})`;
    }
    function describe(el, inside) {
      if (!el) return "(nothing found under this mark)";
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const attrs = ["role", "aria-label", "href", "type", "name", "placeholder", "src", "alt", "title", "disabled"]
        .filter((a) => el.hasAttribute(a))
        .map((a) => `${a}="${(el.getAttribute(a) || "").slice(0, 150)}"`)
        .join(" ");
      let html = el.outerHTML.replace(/\s+/g, " ");
      if (html.length > 1500) html = html.slice(0, 1500) + "…";
      return [
        `Element: ${short(el)}`,
        attrs ? `Attributes: ${attrs}` : "",
        `Box: ${Math.round(r.width)}×${Math.round(r.height)} at (${Math.round(r.left)}, ${Math.round(r.top)}); color ${cs.color}, background ${cs.backgroundColor}, font ${cs.fontSize} ${cs.fontFamily.split(",")[0]}${cs.display === "none" || cs.visibility === "hidden" ? "; HIDDEN" : ""}`,
        inside.length ? `Also inside this mark:\n${inside.map((c) => "  - " + short(c)).join("\n")}` : "",
        `HTML: ${html}`,
      ]
        .filter(Boolean)
        .join("\n");
    }

    function finish(ok) {
      removeEventListener("keydown", onKey, true);
      removeEventListener("resize", resize);
      if (!ok) {
        root.remove();
        return resolve(null);
      }
      const marks = strokes.map((pts, i) => {
        const { el, inside } = elementFor(pts);
        return { n: i + 1, description: describe(el, inside) };
      });
      bar.style.display = "none"; // keep the marks visible for the screenshot
      canvas.style.cursor = "default";
      resolve({ url: location.href, marks });
    }
    function onKey(e) {
      if (e.key === "Escape") finish(false);
      else if (e.key === "Enter" && strokes.length) finish(true);
      else if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        strokes.pop();
        redraw();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    }
    shadow.querySelector(".undo").onclick = () => {
      strokes.pop();
      redraw();
    };
    shadow.querySelector(".cancel").onclick = () => finish(false);
    doneBtn.onclick = () => finish(true);
    addEventListener("keydown", onKey, true);
    addEventListener("resize", resize);
    resize();
  });
}
