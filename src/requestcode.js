// Turns a captured request into code you can paste and re-run: cURL or fetch().
// (Postman imports cURL: Import -> Raw text.)

const SKIP = /^(:|content-length$|host$|connection$|accept-encoding$)/i; // set by the client itself
const SENSITIVE = /^(authorization|cookie|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // POSIX shell single-quote

function headerList(r, redact) {
  return Object.entries(r.requestHeaders ?? {})
    .filter(([k]) => !SKIP.test(k))
    .map(([k, v]) => [k, redact && SENSITIVE.test(k) ? "<redacted>" : String(v)]);
}

function notes(r, redact) {
  const n = [];
  if (redact && Object.keys(r.requestHeaders ?? {}).some((k) => SENSITIVE.test(k))) n.push("auth/cookie headers redacted");
  if (r.postData?.endsWith("…")) n.push("request body was truncated when captured");
  if (r.postData === "[FormData]") n.push("FormData body can't be reproduced; add -F fields by hand");
  if (r.id?.startsWith("L") && !Object.keys(r.requestHeaders ?? {}).length) n.push("light capture: only headers set by the page's code are known");
  return n;
}

export function toCurl(r, { redact = false } = {}) {
  const parts = [`curl ${sq(r.url)}`];
  const hasBody = r.postData != null && r.postData !== "";
  if (r.method !== "GET" && !(r.method === "POST" && hasBody)) parts.push(`-X ${r.method}`);
  for (const [k, v] of headerList(r, redact)) parts.push(`-H ${sq(`${k}: ${v}`)}`);
  if (hasBody) parts.push(`--data-raw ${sq(r.postData)}`);
  if (Object.keys(r.requestHeaders ?? {}).some((k) => /^accept-encoding$/i.test(k))) parts.push("--compressed");
  const n = notes(r, redact);
  return (n.length ? `# Note: ${n.join("; ")}\n` : "") + parts.join(" \\\n  ");
}

export function toFetch(r, { redact = false } = {}) {
  const init = { method: r.method };
  const h = Object.fromEntries(headerList(r, redact).filter(([k]) => !/^(user-agent|referer|origin|sec-|cookie$)/i.test(k)));
  if (Object.keys(h).length) init.headers = h;
  if (r.postData != null && r.postData !== "" && r.method !== "GET") init.body = r.postData;
  if (Object.keys(r.requestHeaders ?? {}).some((k) => /^cookie$/i.test(k))) init.credentials = "include";
  const n = notes(r, redact);
  return (n.length ? `// Note: ${n.join("; ")}\n` : "") + `await fetch(${JSON.stringify(r.url)}, ${JSON.stringify(init, null, 2)});`;
}
