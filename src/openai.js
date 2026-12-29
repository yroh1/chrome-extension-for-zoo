// OpenAI-compatible provider: OpenAI, and local/self-hosted models (Qwen, Llama,
// Mistral, …) served by Ollama, LM Studio, vLLM, llama.cpp, or a gateway.
// The conversation is stored in one format for both providers; this file converts
// it to Chat Completions messages on each request, so you can switch mid-chat.
import { parseHeaders, runTool, systemFor, toolsFor } from "./claude.js";
import { pdfToText } from "./pdftext.js";

export class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const openaiTools = (settings) => toolsFor(settings).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));

function endpoint(settings) {
  return settings.oaBaseURL.replace(/\/+$/, "") + "/chat/completions";
}

function headers(settings) {
  return {
    "content-type": "application/json",
    ...(settings.oaKey ? { authorization: `Bearer ${settings.oaKey}` } : {}),
    ...parseHeaders(settings.extraHeaders),
  };
}

// ---- stored conversation -> Chat Completions messages ----

async function blockToParts(block, settings) {
  if (block.type === "text") return [{ type: "text", text: block.text }];
  if (block.type === "image") {
    if (!settings.oaVision) return [{ type: "text", text: "[An image was attached, but this model is set as unable to see images.]" }];
    return [{ type: "image_url", image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } }];
  }
  if (block.type === "document") {
    const title = block.title ?? "document";
    let text;
    if (block.source.type === "text") text = block.source.data;
    else if (block.source.type === "base64") text = await pdfToText(block.source.data, title);
    else text = `(document at ${block.source.url})`;
    return [{ type: "text", text: `<document title="${title}">\n${text}\n</document>` }];
  }
  return [];
}

async function toMessages(history, system, settings) {
  const out = [{ role: "system", content: system }];
  for (const msg of history) {
    const blocks = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : msg.content;
    if (msg.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const calls = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      out.push({ role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // user turn: tool results become role "tool" messages; the rest one user message
    const extra = [];
    for (const b of blocks.filter((x) => x.type === "tool_result")) {
      const content = typeof b.content === "string" ? [{ type: "text", text: b.content }] : b.content ?? [];
      const parts = (await Promise.all(content.map((c) => blockToParts(c, { ...settings, oaVision: false })))).flat();
      out.push({ role: "tool", tool_call_id: b.tool_use_id, content: (b.is_error ? "ERROR: " : "") + parts.map((p) => p.text).join("\n") });
      // Images returned by tools can't go in a tool message; show them in a user message instead.
      const imgs = content.filter((c) => c.type === "image");
      if (imgs.length && settings.oaVision) extra.push(...(await Promise.all(imgs.map((c) => blockToParts(c, settings)))).flat());
    }
    const rest = blocks.filter((x) => x.type !== "tool_result");
    const parts = [...(await Promise.all(rest.map((b) => blockToParts(b, settings)))).flat(), ...extra];
    if (!parts.length) continue;
    const textOnly = parts.every((p) => p.type === "text");
    out.push({ role: "user", content: textOnly ? parts.map((p) => p.text).join("\n\n") : parts });
  }
  return fitToContext(out, settings);
}

// Local models have small context windows. Drop the oldest turns first, then
// shorten the longest texts, until the estimate fits (~3.5 chars per token).
function fitToContext(messages, settings) {
  const budget = Math.max(4000, (settings.oaContextTokens || 32000) - 4096) * 3.5;
  const size = (m) => (typeof m.content === "string" ? m.content.length : (m.content ?? []).reduce((n, p) => n + (p.text?.length ?? 2000), 0)) + JSON.stringify(m.tool_calls ?? "").length;
  const total = () => messages.reduce((n, m) => n + size(m), 0);

  // whole turns start at a plain user message; keep the system message and the last turn
  const turnStarts = () => messages.map((m, i) => (m.role === "user" ? i : -1)).filter((i) => i > 0);
  while (total() > budget && turnStarts().length > 1) {
    const [first, second] = turnStarts();
    messages.splice(first, second - first);
  }
  while (total() > budget) {
    let longest = null;
    for (const m of messages) {
      const items = typeof m.content === "string" ? [m] : (m.content ?? []).filter((p) => p.type === "text");
      for (const it of items) {
        const len = it === m ? m.content.length : it.text.length;
        if (!longest || len > longest.len) longest = { it, m, len };
      }
    }
    if (!longest || longest.len < 2000) break;
    const keep = Math.max(1500, Math.floor(longest.len - (total() - budget) - 200));
    const cut = (s) => s.slice(0, keep) + `\n…[trimmed to fit the model's context window]`;
    if (longest.it === longest.m) longest.m.content = cut(longest.m.content);
    else longest.it.text = cut(longest.it.text);
  }
  return messages;
}

// ---- streaming ----

// Some models (e.g. Qwen) stream their reasoning inside <think>…</think>; hide it.
function thinkFilter(onText, onThinking) {
  let inThink = false;
  let buf = "";
  function push(chunk) {
    buf += chunk;
    let out = "";
    for (;;) {
      if (inThink) {
        const end = buf.indexOf("</think>");
        if (end < 0) {
          buf = buf.slice(-8); // keep a possible partial "</think>"
          onThinking();
          break;
        }
        buf = buf.slice(end + 8);
        inThink = false;
        continue;
      }
      const start = buf.indexOf("<think>");
      if (start >= 0) {
        out += buf.slice(0, start);
        buf = buf.slice(start + 7);
        inThink = true;
        continue;
      }
      // hold back a trailing partial "<think" for the next chunk
      const lt = buf.lastIndexOf("<");
      const hold = lt >= 0 && "<think>".startsWith(buf.slice(lt)) ? buf.length - lt : 0;
      out += buf.slice(0, buf.length - hold);
      buf = buf.slice(buf.length - hold);
      break;
    }
    if (out) onText(out);
  }
  function flush() {
    if (!inThink && buf) onText(buf);
    buf = "";
  }
  return { push, flush };
}

let usageOption; // false once a server has rejected stream_options

async function streamCompletion(settings, messages, signal, callbacks) {
  const send = (withUsage) =>
    fetch(endpoint(settings), {
      method: "POST",
      headers: headers(settings),
      body: JSON.stringify({ model: settings.oaModel, messages, tools: openaiTools(settings), stream: true, ...(withUsage ? { stream_options: { include_usage: true } } : {}) }),
      signal,
    });
  let res;
  try {
    res = await send(usageOption !== false);
    // Some servers reject stream_options (used for token counts): retry once without it.
    if (res.status === 400 && usageOption !== false) {
      const body = await res.clone().text();
      if (/stream_options|include_usage/i.test(body)) {
        usageOption = false;
        res = await send(false);
      }
    }
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new ProviderError(`Couldn't reach ${settings.oaBaseURL}. Is the model server (or the local proxy) running?`);
  }
  if (!res.ok) throw await httpError(res, settings);
  let usage = null;

  const textOut = { text: "" };
  const filter = thinkFilter(
    (t) => {
      textOut.text += t;
      callbacks.onStatus("");
      callbacks.onText(t);
    },
    () => callbacks.onStatus("Thinking…"),
  );
  const calls = [];
  let finish = null;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      const data = line.replace(/^data:\s?/, "").trim();
      if (!line.startsWith("data:") || !data || data === "[DONE]") continue;
      let evt;
      try {
        evt = JSON.parse(data);
      } catch {
        continue;
      }
      if (evt.error) throw new ProviderError(evt.error.message ?? JSON.stringify(evt.error));
      if (evt.usage) usage = evt.usage;
      const choice = evt.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      if (d.reasoning_content || d.reasoning) callbacks.onStatus("Thinking…");
      if (d.content) filter.push(d.content);
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? calls.length;
        calls[i] ??= { id: "", name: "", args: "" };
        if (tc.id) calls[i].id = tc.id;
        if (tc.function?.name) calls[i].name += tc.function.name;
        if (tc.function?.arguments) calls[i].args += tc.function.arguments;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
  }
  filter.flush();
  return { text: textOut.text, calls: calls.filter(Boolean), finish, usage };
}

async function httpError(res, settings) {
  let detail = "";
  try {
    const body = await res.text();
    detail = JSON.parse(body).error?.message ?? body;
  } catch {
    /* no body */
  }
  detail = String(detail).slice(0, 300);
  const local = /localhost|127\.0\.0\.1|\[::1\]/.test(settings.oaBaseURL);
  if (res.status === 401) return new ProviderError("The endpoint rejected the API key (401). Check it in ⚙ Settings.", 401);
  if (res.status === 403 && local)
    return new ProviderError("The local model server refused the extension (403). Ollama blocks browser extensions by default: run the included local proxy (see README), or start Ollama with OLLAMA_ORIGINS=chrome-extension://*.", 403);
  if (res.status === 404) return new ProviderError(`Not found (404): check the base URL (it usually ends in /v1) and the model name "${settings.oaModel}". ${detail}`, 404);
  if (res.status === 429) return new ProviderError("Rate limited (429). Wait a moment and try again.", 429);
  if (res.status === 400 && /tool|function/i.test(detail))
    return new ProviderError(`This model or server doesn't support tool calling, which the extension needs: ${detail}`, 400);
  return new ProviderError(`Endpoint error ${res.status}: ${detail}`, res.status);
}

// ---- the loop (mirrors claude.js ask) ----

export async function askOpenAI({ settings, history, userContent, ctx, signal, callbacks }) {
  history.push({ role: "user", content: userContent });
  const system = systemFor(settings);

  const totals = { input: 0, cached: 0, output: 0 };
  for (let step = 0; step < 25; step++) {
    callbacks.onStatus("Thinking…");
    const messages = await toMessages(history, system, settings);
    const { text, calls, finish, usage } = await streamCompletion(settings, messages, signal, callbacks);
    if (usage) {
      totals.input += usage.prompt_tokens ?? 0;
      totals.cached += usage.prompt_tokens_details?.cached_tokens ?? 0;
      totals.output += usage.completion_tokens ?? 0;
      callbacks.onUsage?.({ ...totals });
    }

    const content = [];
    if (text) content.push({ type: "text", text });
    const parsed = calls.map((c, i) => {
      const id = c.id || `call_${Date.now().toString(36)}_${i}`;
      let input = null;
      try {
        input = c.args.trim() ? JSON.parse(c.args) : {};
      } catch {
        /* invalid JSON from the model */
      }
      return { id, name: c.name, input };
    });
    for (const p of parsed) content.push({ type: "tool_use", id: p.id, name: p.name, input: p.input ?? {} });
    history.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "" }] });

    if (!parsed.length) {
      if (finish === "length") callbacks.onText("\n\n_(Response hit the length limit.)_");
      return;
    }
    const results = await Promise.all(
      parsed.map(async (p) => {
        const done = callbacks.onToolCall(p.name, p.input ?? {});
        if (!p.input || typeof p.input !== "object") {
          done?.(false);
          return { type: "tool_result", tool_use_id: p.id, is_error: true, content: "INVALID_JSON: tool arguments were not valid JSON; try again." };
        }
        try {
          const content = await runTool(p.name, p.input, ctx);
          done?.(true);
          return { type: "tool_result", tool_use_id: p.id, content };
        } catch (e) {
          done?.(false);
          return { type: "tool_result", tool_use_id: p.id, is_error: true, content: String(e?.message ?? e) };
        }
      }),
    );
    history.push({ role: "user", content: results });
  }
  callbacks.onText("\n\n_(Stopped after 25 tool steps.)_");
}

export async function testOpenAI(settings) {
  let res;
  try {
    res = await fetch(endpoint(settings), {
      method: "POST",
      headers: headers(settings),
      body: JSON.stringify({ model: settings.oaModel, messages: [{ role: "user", content: "Reply with just: OK" }], stream: false }),
    });
  } catch {
    throw new ProviderError(`Couldn't reach ${settings.oaBaseURL}. Is the model server (or the local proxy) running?`);
  }
  if (!res.ok) throw await httpError(res, settings);
  const body = await res.json();
  return `Connected · ${body.model ?? settings.oaModel}`;
}
