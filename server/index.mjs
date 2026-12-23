// Messages service for adityajyoti.in. No dependencies: node:http + node:sqlite.
//
// Two listeners, on purpose:
//   PUBLIC_PORT (8801)  POST /api/messages, GET /api/health. Routed from the
//                       internet (crowclub -> slat Traefik -> here).
//   INBOX_PORT  (8802)  the inbox, HTML only, HTTP Basic auth with
//                       INBOX_PASSWORD. Never routed publicly; tailnet only.
//
// What gets stored: the text the visitor typed (message, optional name and
// contact) and a timestamp. Not the IP, not the user agent, nothing else.
// IPs are used only in memory, HMAC'd with a key that dies with the process,
// to rate limit.
//
// Environment:
//   DB_PATH          default /data/messages.db
//   INBOX_PASSWORD   inbox is disabled when unset
//   ALLOWED_ORIGINS  comma-separated, default https://adityajyoti.in
//   TRUSTED_HOPS     proxies in front that append to X-Forwarded-For (default 2:
//                    crowclub sets it, slat appends crowclub). 0 = use the socket.
//   NTFY_URL         optional, e.g. https://ntfy.kerch.cloud/website
//   NTFY_TOKEN       optional bearer token for NTFY_URL
//   MAX_MESSAGES     refuse new ones past this many stored (default 10000)

import http from "node:http";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const env = process.env;
const PUBLIC_PORT = Number(env.PUBLIC_PORT || 8801);
const INBOX_PORT = Number(env.INBOX_PORT || 8802);
const DB_PATH = env.DB_PATH || "/data/messages.db";
const INBOX_PASSWORD = env.INBOX_PASSWORD || "";
const ALLOWED_ORIGINS = new Set(
  (env.ALLOWED_ORIGINS || "https://adityajyoti.in")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);
const TRUSTED_HOPS = Number(env.TRUSTED_HOPS ?? 2);
const NTFY_URL = env.NTFY_URL || "";
const NTFY_TOKEN = env.NTFY_TOKEN || "";
const MAX_MESSAGES = Number(env.MAX_MESSAGES || 10000);

const LIMITS = { name: 100, contact: 200, message: 5000, body: 16 * 1024 };
const MIN_ELAPSED_MS = 2500; // faster than this from page load is a bot
const PER_IP = [
  { windowMs: 10 * 60_000, max: 5 },
  { windowMs: 24 * 60 * 60_000, max: 20 },
];
const GLOBAL_PER_DAY = 300;

// ------------------------------------------------------------------ storage

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY,
    created_at TEXT    NOT NULL,
    name       TEXT,
    contact    TEXT,
    body       TEXT    NOT NULL,
    read       INTEGER NOT NULL DEFAULT 0
  );
`);
const q = {
  insert: db.prepare(
    "INSERT INTO messages (created_at, name, contact, body) VALUES (?, ?, ?, ?)"
  ),
  count: db.prepare("SELECT COUNT(*) AS n FROM messages"),
  list: db.prepare(
    "SELECT id, created_at, name, contact, body, read FROM messages ORDER BY id DESC LIMIT ? OFFSET ?"
  ),
  unread: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE read = 0"),
  setRead: db.prepare("UPDATE messages SET read = ? WHERE id = ?"),
  remove: db.prepare("DELETE FROM messages WHERE id = ?"),
};

// --------------------------------------------------------------- rate limit

const ipKey = crypto.randomBytes(32); // never persisted
const hits = new Map(); // hmac(ip) -> [timestamps]
let globalHits = [];

const hashIp = (ip) =>
  crypto.createHmac("sha256", ipKey).update(ip).digest("base64url");

function allow(ip) {
  const now = Date.now();
  const day = 24 * 60 * 60_000;
  globalHits = globalHits.filter((t) => now - t < day);
  if (globalHits.length >= GLOBAL_PER_DAY) return false;

  const key = hashIp(ip);
  const list = (hits.get(key) || []).filter((t) => now - t < day);
  for (const { windowMs, max } of PER_IP) {
    if (list.filter((t) => now - t < windowMs).length >= max) {
      hits.set(key, list);
      return false;
    }
  }
  list.push(now);
  hits.set(key, list);
  globalHits.push(now);
  return true;
}

// Drop idle entries so the map can't grow without bound.
setInterval(() => {
  const now = Date.now();
  for (const [k, list] of hits) {
    if (!list.some((t) => now - t < 24 * 60 * 60_000)) hits.delete(k);
  }
}, 10 * 60_000).unref();

// The client is the address the outermost trusted proxy saw. Each trusted
// proxy appends its peer, so with N hops it sits N entries from the end.
// Anything a client puts in front is ignored.
function clientIp(req) {
  if (TRUSTED_HOPS > 0) {
    const xff = String(req.headers["x-forwarded-for"] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (xff.length >= TRUSTED_HOPS) return xff[xff.length - TRUSTED_HOPS];
  }
  return req.socket.remoteAddress || "unknown";
}

// ------------------------------------------------------------------ helpers

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string";
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": isJson ? "application/json" : "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > limit) return reject(Object.assign(new Error("too large"), { status: 413 }));
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Keep newlines and tabs, drop other control characters (and bidi overrides,
// which can make a message display differently from what it contains).
const clean = (v, max) =>
  typeof v === "string"
    ? v
        .replace(/\r\n?/g, "\n")
        .replace(/[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, "")
        .trim()
        .slice(0, max)
    : "";

const escapeHtml = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

function notify(msg) {
  if (!NTFY_URL) return;
  const headers = { Title: "New message on adityajyoti.in", Tags: "envelope" };
  if (NTFY_TOKEN) headers.Authorization = `Bearer ${NTFY_TOKEN}`;
  const from = msg.name || "anonymous";
  fetch(NTFY_URL, {
    method: "POST",
    headers,
    body: `${from}: ${msg.body.slice(0, 280)}${msg.body.length > 280 ? "..." : ""}`,
    signal: AbortSignal.timeout(5000),
  }).catch((err) => console.error("ntfy failed:", err.message));
}

// ------------------------------------------------------------- public side

async function handlePublic(req, res) {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/api/health" && req.method === "GET") {
    return send(res, 200, { ok: true });
  }
  if (url.pathname !== "/api/messages") return send(res, 404, { error: "not found" });
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { Allow: "POST" });

  // Browsers always send Origin on a POST from fetch(). Forgeable by scripts,
  // so this only filters noise; the limits below are the real defence.
  if (!ALLOWED_ORIGINS.has(String(req.headers.origin || ""))) {
    return send(res, 403, { error: "forbidden" });
  }
  if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
    return send(res, 415, { error: "send JSON" });
  }

  let data;
  try {
    data = JSON.parse(await readBody(req, LIMITS.body));
  } catch (err) {
    return send(res, err.status || 400, { error: err.status === 413 ? "that's too long" : "bad request" });
  }
  if (!data || typeof data !== "object") return send(res, 400, { error: "bad request" });

  const message = clean(data.message, LIMITS.message + 1);
  if (!message) return send(res, 400, { error: "the message is empty" });
  if (message.length > LIMITS.message) {
    return send(res, 400, { error: `keep it under ${LIMITS.message} characters` });
  }

  // Honeypot filled, or posted faster than a person types: pretend it worked
  // so the bot learns nothing, and keep nothing.
  if (data.website || !(Number(data.elapsed) >= MIN_ELAPSED_MS)) {
    return send(res, 201, { ok: true });
  }

  if (!allow(clientIp(req))) return send(res, 429, { error: "slow down" }, { "Retry-After": "600" });
  if (q.count.get().n >= MAX_MESSAGES) {
    return send(res, 503, { error: "the inbox is full right now, email me instead" });
  }

  const msg = {
    // Minute precision: enough to read the inbox, less to line up with logs.
    created: new Date().toISOString().slice(0, 16) + "Z",
    name: clean(data.name, LIMITS.name) || null,
    contact: clean(data.contact, LIMITS.contact) || null,
    body: message,
  };
  q.insert.run(msg.created, msg.name, msg.contact, msg.body);
  notify(msg);
  return send(res, 201, { ok: true });
}

// -------------------------------------------------------------- inbox side

function authorised(req) {
  const header = String(req.headers.authorization || "");
  if (!header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const password = decoded.slice(decoded.indexOf(":") + 1);
  // Compare digests so length differences don't leak through timing.
  const a = crypto.createHash("sha256").update(password).digest();
  const b = crypto.createHash("sha256").update(INBOX_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// A page elsewhere must not be able to drive the inbox with this browser's
// saved credentials (CSRF). Only accept forms posted from the inbox itself.
function sameOrigin(req) {
  const site = req.headers["sec-fetch-site"];
  if (site) return site === "same-origin";
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const INBOX_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
};

function renderInbox(rows, unread, total, page, pageSize) {
  const items = rows
    .map((m) => {
      const who = [m.name ? escapeHtml(m.name) : "<i>anonymous</i>", m.contact ? escapeHtml(m.contact) : ""]
        .filter(Boolean)
        .join(" &middot; ");
      return `<article class="${m.read ? "" : "unread"}">
  <header><span>${who}</span><time>${escapeHtml(m.created_at.replace("T", " ").replace("Z", " UTC"))}</time></header>
  <p>${escapeHtml(m.body)}</p>
  <footer>
    <form method="post" action="/${m.read ? "unread" : "read"}/${m.id}"><button>${m.read ? "mark unread" : "mark read"}</button></form>
    <form method="post" action="/delete/${m.id}"><button class="danger">delete</button></form>
  </footer>
</article>`;
    })
    .join("\n");
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const nav =
    pages > 1
      ? `<nav>${page > 1 ? `<a href="/?page=${page - 1}">newer</a>` : ""} page ${page}/${pages} ${
          page < pages ? `<a href="/?page=${page + 1}">older</a>` : ""
        }</nav>`
      : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Inbox (${unread})</title>
<style>
  :root { color-scheme: light dark; --fg:#3c3836; --bg:#fbf1c7; --mute:#7c6f64; --hi:#d79921; }
  @media (prefers-color-scheme: dark) { :root { --fg:#ebdbb2; --bg:#282828; --mute:#a89984; } }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; color: var(--fg); background: var(--bg); }
  article { border: 2px solid var(--fg); padding: .75rem 1rem; margin: 1rem 0; }
  article.unread { border-left: 8px solid var(--hi); }
  header, footer { display: flex; justify-content: space-between; gap: 1rem; color: var(--mute); font-size: .9rem; }
  footer { justify-content: flex-end; }
  p { white-space: pre-wrap; overflow-wrap: anywhere; margin: .5rem 0; }
  button { font: inherit; background: none; color: inherit; border: 1px solid currentColor; padding: .1rem .6rem; cursor: pointer; }
  .danger { color: #cc241d; }
  nav { text-align: center; } a { color: inherit; }
</style></head><body>
<h1>Inbox</h1><p>${total} message${total === 1 ? "" : "s"}, ${unread} unread.</p>
${items || "<p>Nothing yet.</p>"}
${nav}
</body></html>`;
}

function handleInbox(req, res) {
  if (!authorised(req)) {
    return send(res, 401, "<p>Login required.</p>", {
      ...INBOX_HEADERS,
      "WWW-Authenticate": 'Basic realm="inbox", charset="UTF-8"',
    });
  }
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/") {
    const pageSize = 50;
    const page = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
    const rows = q.list.all(pageSize, (page - 1) * pageSize);
    return send(res, 200, renderInbox(rows, q.unread.get().n, q.count.get().n, page, pageSize), INBOX_HEADERS);
  }

  const action = /^\/(read|unread|delete)\/(\d+)$/.exec(url.pathname);
  if (req.method === "POST" && action) {
    if (!sameOrigin(req)) return send(res, 403, "<p>Forbidden.</p>", INBOX_HEADERS);
    const id = Number(action[2]);
    if (action[1] === "delete") q.remove.run(id);
    else q.setRead.run(action[1] === "read" ? 1 : 0, id);
    req.resume();
    return send(res, 303, "", { ...INBOX_HEADERS, Location: "/" });
  }

  return send(res, 404, "<p>Not found.</p>", INBOX_HEADERS);
}

// ------------------------------------------------------------------ servers

function serve(name, port, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      console.error(`${name}:`, err);
      if (!res.headersSent) send(res, 500, { error: "server error" });
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  server.listen(port, "0.0.0.0", () => console.log(`${name} listening on :${port}`));
  return server;
}

const servers = [serve("public", PUBLIC_PORT, handlePublic)];
if (INBOX_PASSWORD.length >= 12) servers.push(serve("inbox", INBOX_PORT, handleInbox));
else console.warn("INBOX_PASSWORD unset or shorter than 12 characters: inbox disabled");

const shutdown = () => {
  servers.forEach((s) => s.close());
  db.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
