#!/usr/bin/env node
// server.mjs — Xtream JSON API + HLS streaming gateway.
//
// JSON routes:
//   GET /health                       → server + cache status
//   GET /channels                     → every channel as JSON
//   GET /channels?q=&group=&limit=&offset=
//   GET /channel/:id                  → single channel record
//   GET /groups                       → group list + counts
//
// Streaming routes:
//   GET /stream/:id.m3u8              → signed HLS playlist (give THIS url to any HLS player)
//   GET /stream/:id.ts                → MPEG-TS continuous proxy (through residential proxy)
//   GET /p?u=&e=&s=                   → signed upstream proxy (used internally by playlists)
//
// CORS wide open on everything. Point video.js / hls.js / JW Player at /stream/:id.m3u8.
//
// Config (first available source wins):
//   1. admin-settings.json beside this file
//   2. $ADMIN_SETTINGS_PATH file (override path, useful for Docker volumes)
//   3. $XTREAM_HOST / $XTREAM_USERNAME / $XTREAM_PASSWORD / $XTREAM_HTTP_PROXY
//
// No npm dependencies — Node.js >= 18 only.

import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { connect as tlsConnect } from "node:tls";
import { connect as netConnect } from "node:net";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// ============================================================================
// Config
// ============================================================================
function loadConfig() {
  const path = (process.env.ADMIN_SETTINGS_PATH || "admin-settings.json").trim();
  const absPath = resolve(path);

  let host = (process.env.XTREAM_HOST || "").replace(/\/+$/, "");
  let username = process.env.XTREAM_USERNAME || "";
  let password = process.env.XTREAM_PASSWORD || "";
  let output = (process.env.XTREAM_OUTPUT || "m3u8").toLowerCase();
  let proxyUrl = process.env.XTREAM_HTTP_PROXY?.trim() || null;
  let streamSecret = process.env.STREAM_SECRET?.trim() || "";
  let bypassMode = (process.env.STREAM_BYPASS_PROXY_MODE || "auto").toLowerCase();

  let settingsFileExists = existsSync(absPath);
  let settingsRaw = null;

  if (settingsFileExists) {
    try {
      settingsRaw = JSON.parse(readFileSync(absPath, "utf-8"));
      const acc = settingsRaw.xtreamAccounts?.find((a) => a.id === settingsRaw.activeXtreamId);
      if (acc) {
        host = (acc.host || host).replace(/\/+$/, "");
        username = acc.username || username;
        password = acc.password || password;
        output = (acc.output || output).toLowerCase();
      }
      const prof = settingsRaw.proxies?.find((p) => p.id === settingsRaw.activeProxyId);
      if (prof?.url) proxyUrl = prof.url;
      if (settingsRaw.streamSecret) streamSecret = settingsRaw.streamSecret;
      if (settingsRaw.streamBypassProxyMode) bypassMode = settingsRaw.streamBypassProxyMode;
    } catch (err) {
      console.error(`[warn] Could not parse ${absPath}: ${err.message}`);
    }
  }

  if (!host || !username || !password) {
    console.error(
      "Missing Xtream credentials. Set XTREAM_HOST / XTREAM_USERNAME / " +
        "XTREAM_PASSWORD env vars, or place a valid admin-settings.json beside this script.",
    );
    process.exit(1);
  }

  // Auto-generate a stable stream secret if none provided, and persist it so
  // signed segment URLs stay valid across restarts.
  if (!streamSecret) {
    streamSecret = randomBytes(32).toString("hex");
    try {
      const next = settingsRaw ?? {};
      next.streamSecret = streamSecret;
      try {
        mkdirSync(dirname(absPath), { recursive: true });
      } catch {
        /* ignore */
      }
      writeFileSync(absPath, JSON.stringify(next, null, 2));
      console.log(`[info] Generated STREAM_SECRET, saved to ${absPath}`);
    } catch (err) {
      console.warn(
        `[warn] Could not persist generated STREAM_SECRET to ${absPath}: ${err.message}. ` +
          "Signed URLs will be invalidated on restart.",
      );
    }
  }

  return { host, username, password, output, proxyUrl, streamSecret, bypassMode };
}

// ============================================================================
// Proxy-aware fetch (HTTP + HTTPS via CONNECT, same strategy as the Next.js app)
// ============================================================================
function openConnectTunnel(proxyHost, proxyPort, targetHost, targetPort, authHeader) {
  return new Promise((resolveFn, rejectFn) => {
    const sock = netConnect(proxyPort, proxyHost);
    sock.once("error", rejectFn);
    sock.once("connect", () => {
      let req = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
      if (authHeader) req += `Proxy-Authorization: ${authHeader}\r\n`;
      req += "\r\n";
      sock.write(req);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      sock.removeListener("data", onData);
      const statusLine = buf.subarray(0, idx).toString("latin1").split("\r\n")[0] || "";
      if (!/^HTTP\/1\.\d\s+200\b/i.test(statusLine)) {
        sock.destroy();
        rejectFn(new Error(`Proxy CONNECT failed: ${statusLine}`));
        return;
      }
      const leftover = buf.subarray(idx + 4);
      if (leftover.length > 0) sock.unshift(leftover);
      resolveFn(sock);
    };
    sock.on("data", onData);
  });
}

async function proxiedFetch(url, { proxyUrl, headers = {} } = {}) {
  const baseHeaders = { "User-Agent": "xtream-json-api/1.1", Accept: "*/*", ...headers };

  if (!proxyUrl) {
    return fetch(url, { headers: baseHeaders, redirect: "follow" });
  }

  const px = new URL(proxyUrl);
  const proxyHost = px.hostname;
  const proxyPort = Number(px.port) || 80;
  const authHeader =
    px.username || px.password
      ? "Basic " +
        Buffer.from(
          `${decodeURIComponent(px.username)}:${decodeURIComponent(px.password)}`,
        ).toString("base64")
      : null;

  const target = new URL(url);
  const isHttps = target.protocol === "https:";
  let socket;
  if (isHttps) {
    const tunnel = await openConnectTunnel(
      proxyHost,
      proxyPort,
      target.hostname,
      Number(target.port) || 443,
      authHeader,
    );
    socket = tlsConnect({ socket: tunnel, servername: target.hostname });
  }

  return new Promise((resolveFn, rejectFn) => {
    const req = isHttps
      ? httpsRequest(
          {
            hostname: target.hostname,
            port: Number(target.port) || 443,
            path: `${target.pathname}${target.search}`,
            method: "GET",
            headers: baseHeaders,
            createConnection: () => socket,
          },
          handleResponse,
        )
      : httpRequest(
          {
            host: proxyHost,
            port: proxyPort,
            path: target.toString(),
            method: "GET",
            headers: {
              ...baseHeaders,
              Host: target.host,
              ...(authHeader ? { "Proxy-Authorization": authHeader } : {}),
            },
          },
          handleResponse,
        );

    function handleResponse(res) {
      const outHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x));
        else outHeaders.set(k, v);
      }
      const webStream = Readable.toWeb(res);
      resolveFn(
        new Response(webStream, {
          status: res.statusCode || 502,
          statusText: res.statusMessage || "",
          headers: outHeaders,
        }),
      );
    }

    req.on("error", rejectFn);
    req.end();
  });
}

// ============================================================================
// Catalogue (in-memory cache)
// ============================================================================
const cfg = loadConfig();
let cache = null;
let loader = null;

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function buildStreamUrl(streamId, ext) {
  return `${cfg.host}/live/${cfg.username}/${cfg.password}/${streamId}.${ext}`;
}

async function loadCatalogue() {
  if (cache) return cache;
  if (!loader) {
    loader = (async () => {
      const api = (action) =>
        `${cfg.host}/player_api.php?username=${encodeURIComponent(cfg.username)}` +
        `&password=${encodeURIComponent(cfg.password)}&action=${action}`;
      const [sRes, cRes] = await Promise.all([
        proxiedFetch(api("get_live_streams"), { proxyUrl: cfg.proxyUrl }),
        proxiedFetch(api("get_live_categories"), { proxyUrl: cfg.proxyUrl }),
      ]);
      if (!sRes.ok) throw new Error(`get_live_streams HTTP ${sRes.status}`);
      const streams = await sRes.json();
      const cats = cRes.ok ? await cRes.json() : [];
      const catName = new Map();
      for (const c of cats || []) catName.set(String(c.category_id), String(c.category_name || ""));
      const list = [];
      const idToStream = new Map();
      const seen = new Set();
      for (const s of streams || []) {
        if (!s?.stream_id || !s?.name) continue;
        const name = String(s.name).trim();
        let id = `${slugify(name)}-${s.stream_id}` || `ch-${s.stream_id}`;
        if (seen.has(id)) id = `ch-${s.stream_id}`;
        seen.add(id);
        const record = {
          id,
          streamId: s.stream_id,
          name,
          group: catName.get(String(s.category_id)) || "Uncategorised",
          logo: s.stream_icon || null,
        };
        list.push(record);
        idToStream.set(id, record);
      }
      cache = { list, idToStream, loadedAt: Date.now() };
      // 6h in-memory expiry.
      setTimeout(() => {
        cache = null;
      }, 6 * 60 * 60 * 1000).unref?.();
      return cache;
    })().finally(() => {
      loader = null;
    });
  }
  return loader;
}

// ============================================================================
// Signed URL helpers (HMAC-SHA256, first 32 hex chars)
// ============================================================================
function sign(payload) {
  return createHmac("sha256", cfg.streamSecret).update(payload).digest("hex").slice(0, 32);
}

function signUpstreamUrl(upstreamUrl, ttlSeconds = 3600) {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const u = Buffer.from(upstreamUrl, "utf-8").toString("base64url");
  const sig = sign(`${u}|${expiry}`);
  return `/p?u=${u}&e=${expiry}&s=${sig}`;
}

function verifySignedUrl(u, e, s) {
  if (!u || !e || !s) return null;
  const expiry = Number(e);
  if (!expiry || expiry < Math.floor(Date.now() / 1000)) return null;
  const expectedSig = sign(`${u}|${e}`);
  const a = Buffer.from(s, "utf-8");
  const b = Buffer.from(expectedSig, "utf-8");
  if (a.length !== b.length) return null;
  if (!timingSafeEqual(a, b)) return null;
  try {
    return Buffer.from(u, "base64url").toString("utf-8");
  } catch {
    return null;
  }
}

// ============================================================================
// HLS playlist rewriter
// Replaces every absolute/relative URL inside the playlist with a signed
// gateway URL, so players never fetch Xtream directly.
// ============================================================================
function rewritePlaylist(playlistText, baseUrl) {
  const base = new URL(baseUrl);
  const lines = playlistText.split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const line = raw;
    if (line.startsWith("#")) {
      // Rewrite URIs embedded in tags (encryption keys, I-frame playlists,
      // media variants, etc.)
      const rewritten = line.replace(/URI="([^"]+)"/g, (_m, uri) => {
        const abs = new URL(uri, base).toString();
        return `URI="${signUpstreamUrl(abs)}"`;
      });
      out.push(rewritten);
    } else if (line.trim().length === 0) {
      out.push(line);
    } else {
      const abs = new URL(line.trim(), base).toString();
      out.push(signUpstreamUrl(abs));
    }
  }
  return out.join("\n");
}

function isPlaylistContentType(ct = "") {
  const t = ct.toLowerCase();
  return (
    t.includes("mpegurl") ||
    t.includes("vnd.apple.mpegurl") ||
    t.includes("x-mpegurl")
  );
}

function looksLikeM3u8Url(url) {
  try {
    const u = new URL(url);
    return u.pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

// Residential-proxy bypass decision — manifests go through proxy (to keep the
// Xtream auth on a residential IP), segments can skip it so we don't burn
// proxy bandwidth on video bytes.
function shouldBypassProxy(upstreamUrl, { isPlaylistRequest }) {
  if (cfg.bypassMode === "off") return false;
  if (cfg.bypassMode === "always") return !isPlaylistRequest;
  // auto: bypass only when the upstream host differs from the Xtream origin
  // (typical CDN offload pattern); keep manifests on the proxied path.
  try {
    const xtream = new URL(cfg.host);
    const target = new URL(upstreamUrl);
    if (isPlaylistRequest) return false;
    return target.hostname !== xtream.hostname;
  } catch {
    return false;
  }
}

// ============================================================================
// HTTP helpers
// ============================================================================
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type",
  };
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...corsHeaders(),
  });
  res.end(payload);
}

function text(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

// ============================================================================
// Routes
// ============================================================================
async function handleChannelsList(res, url) {
  const { list } = await loadCatalogue();
  const q = (url.searchParams.get("q") || "").toLowerCase().trim();
  const group = url.searchParams.get("group") || "";
  const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
  const limit = Math.min(10_000, Math.max(1, Number(url.searchParams.get("limit") || 1000)));
  let filtered = list;
  if (group) filtered = filtered.filter((c) => c.group === group);
  if (q) filtered = filtered.filter((c) => c.name.toLowerCase().includes(q));
  const items = filtered.slice(offset, offset + limit).map((c) => ({
    id: c.id,
    name: c.name,
    group: c.group,
    logo: c.logo,
    streamUrl: `/stream/${c.id}.m3u8`,
    tsStreamUrl: `/stream/${c.id}.ts`,
  }));
  return json(res, 200, { total: filtered.length, offset, limit, items });
}

async function handleSingleChannel(res, id) {
  const { idToStream } = await loadCatalogue();
  const c = idToStream.get(id);
  if (!c) return json(res, 404, { error: "Channel not found." });
  return json(res, 200, {
    id: c.id,
    name: c.name,
    group: c.group,
    logo: c.logo,
    streamUrl: `/stream/${c.id}.m3u8`,
    tsStreamUrl: `/stream/${c.id}.ts`,
    directXtreamM3u8: buildStreamUrl(c.streamId, "m3u8"),
    directXtreamTs: buildStreamUrl(c.streamId, "ts"),
  });
}

async function handleGroups(res) {
  const { list } = await loadCatalogue();
  const counts = new Map();
  for (const c of list) counts.set(c.group, (counts.get(c.group) ?? 0) + 1);
  const groups = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
  return json(res, 200, { total: list.length, groups });
}

// ---- /stream/:id.m3u8 — the user-facing playable URL -----------------------
async function handleStreamM3u8(req, res, id) {
  const { idToStream } = await loadCatalogue();
  const c = idToStream.get(id);
  if (!c) return json(res, 404, { error: "Channel not found." });

  const upstream = buildStreamUrl(c.streamId, "m3u8");
  const upstreamRes = await proxiedFetch(upstream, { proxyUrl: cfg.proxyUrl });
  if (!upstreamRes.ok) {
    return json(res, 502, { error: `Upstream HTTP ${upstreamRes.status}` });
  }

  // Upstream may redirect to a CDN; use the final URL as the playlist base.
  const finalUrl = upstreamRes.url || upstream;
  const body = await upstreamRes.text();
  const rewritten = rewritePlaylist(body, finalUrl);

  res.writeHead(200, {
    "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(),
  });
  res.end(rewritten);
}

// ---- /stream/:id.ts — continuous MPEG-TS relay -----------------------------
async function handleStreamTs(req, res, id) {
  const { idToStream } = await loadCatalogue();
  const c = idToStream.get(id);
  if (!c) return json(res, 404, { error: "Channel not found." });

  const upstream = buildStreamUrl(c.streamId, "ts");
  const upstreamRes = await proxiedFetch(upstream, { proxyUrl: cfg.proxyUrl });
  if (!upstreamRes.ok || !upstreamRes.body) {
    return json(res, 502, { error: `Upstream HTTP ${upstreamRes.status}` });
  }

  const headers = {
    "Content-Type": upstreamRes.headers.get("content-type") || "video/mp2t",
    "Cache-Control": "no-store",
    ...corsHeaders(),
  };
  const len = upstreamRes.headers.get("content-length");
  if (len) headers["Content-Length"] = len;
  res.writeHead(200, headers);

  // Pipe body to the response. Abort upstream when the client disconnects.
  const reader = upstreamRes.body.getReader();
  const abort = () => reader.cancel().catch(() => {});
  req.on("close", abort);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise((r) => res.once("drain", r));
      }
    }
  } catch {
    /* client disconnected */
  } finally {
    res.end();
  }
}

// ---- /p?u=...&e=...&s=... — signed proxy for segments + nested playlists ---
async function handleSignedProxy(req, res, url) {
  const upstream = verifySignedUrl(
    url.searchParams.get("u"),
    url.searchParams.get("e"),
    url.searchParams.get("s"),
  );
  if (!upstream) return text(res, 403, "Invalid or expired signed URL");

  const isPlaylistRequest = looksLikeM3u8Url(upstream);
  const bypass = shouldBypassProxy(upstream, { isPlaylistRequest });
  const effectiveProxy = bypass ? null : cfg.proxyUrl;

  const upstreamHeaders = {};
  const range = req.headers.range;
  if (range) upstreamHeaders.Range = range;

  let upstreamRes;
  try {
    upstreamRes = await proxiedFetch(upstream, {
      proxyUrl: effectiveProxy,
      headers: upstreamHeaders,
    });
  } catch (err) {
    return text(res, 502, `Upstream fetch failed: ${err?.message || err}`);
  }

  const upstreamType = upstreamRes.headers.get("content-type") || "";
  const treatAsPlaylist = isPlaylistRequest || isPlaylistContentType(upstreamType);

  if (treatAsPlaylist) {
    if (!upstreamRes.ok) {
      return text(res, 502, `Upstream playlist HTTP ${upstreamRes.status}`);
    }
    const finalUrl = upstreamRes.url || upstream;
    const body = await upstreamRes.text();
    const rewritten = rewritePlaylist(body, finalUrl);
    res.writeHead(200, {
      "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(),
    });
    res.end(rewritten);
    return;
  }

  // Binary pass-through (segments, keys, anything else).
  const outHeaders = {
    "Content-Type": upstreamType || "application/octet-stream",
    "Cache-Control": "public, max-age=5",
    ...corsHeaders(),
  };
  const len = upstreamRes.headers.get("content-length");
  if (len) outHeaders["Content-Length"] = len;
  const cr = upstreamRes.headers.get("content-range");
  if (cr) outHeaders["Content-Range"] = cr;

  res.writeHead(upstreamRes.status, outHeaders);

  if (!upstreamRes.body) {
    res.end();
    return;
  }
  const reader = upstreamRes.body.getReader();
  const abort = () => reader.cancel().catch(() => {});
  req.on("close", abort);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise((r) => res.once("drain", r));
      }
    }
  } catch {
    /* client went away */
  } finally {
    res.end();
  }
}

// ---- /embed?id=... — self-contained iframe-ready player page ---------------
function handleEmbedHtml(res, url) {
  const id = (url.searchParams.get("id") || "").trim();
  const safeId = id.replace(/[^a-zA-Z0-9_.-]/g, "");
  const html = `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Player</title>
<style>
  html,body{margin:0;background:#000;height:100%;overflow:hidden;font-family:system-ui,sans-serif;color:#fff}
  video{width:100%;height:100%;object-fit:contain;background:#000}
  .err{position:absolute;inset:0;display:grid;place-items:center;padding:1rem;text-align:center;font-size:14px}
</style>
</head><body>
<video id="v" controls autoplay playsinline></video>
<div id="err" class="err" style="display:none"></div>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<script>
  var id = ${JSON.stringify(safeId)};
  var src = "/stream/" + id + ".m3u8";
  var video = document.getElementById("v");
  var errEl = document.getElementById("err");
  function fail(msg){errEl.textContent=msg;errEl.style.display="grid";}
  if(!id){fail("No channel id. Use /embed?id=<channel-id>");}
  else if(window.Hls && Hls.isSupported()){
    var hls = new Hls({lowLatencyMode:true});
    hls.loadSource(src);
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, function(e,d){ if(d.fatal) fail("Playback failed: "+d.type); });
  } else if(video.canPlayType("application/vnd.apple.mpegurl")){
    video.src = src;
  } else {
    fail("HLS not supported in this browser.");
  }
</script>
</body></html>`;
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(),
  });
  res.end(html);
}

// ============================================================================
// HTTP server
// ============================================================================
const server = createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    return res.end();
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    return text(res, 405, "Method not allowed");
  }

  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/" || path === "/health") {
      return json(res, 200, {
        ok: true,
        xtreamHost: cfg.host,
        viaProxy: Boolean(cfg.proxyUrl),
        bypassMode: cfg.bypassMode,
        cached: Boolean(cache),
        routes: [
          "/health",
          "/channels",
          "/channel/:id",
          "/groups",
          "/stream/:id.m3u8",
          "/stream/:id.ts",
          "/embed?id=:id",
        ],
      });
    }

    if (path === "/channels") return handleChannelsList(res, url);
    if (path === "/groups") return handleGroups(res);
    if (path === "/p") return handleSignedProxy(req, res, url);
    if (path === "/embed") return handleEmbedHtml(res, url);

    const chMatch = path.match(/^\/channel\/(.+)$/);
    if (chMatch) return handleSingleChannel(res, decodeURIComponent(chMatch[1]));

    const streamMatch = path.match(/^\/stream\/(.+)\.(m3u8|ts)$/);
    if (streamMatch) {
      const id = decodeURIComponent(streamMatch[1]);
      return streamMatch[2] === "ts"
        ? handleStreamTs(req, res, id)
        : handleStreamM3u8(req, res, id);
    }

    return json(res, 404, { error: `Unknown route: ${path}` });
  } catch (err) {
    console.error("[err]", err);
    return json(res, 500, { error: err?.message || String(err) });
  }
});

const PORT = Number(process.env.PORT || 3001);
server.listen(PORT, () => {
  console.log(`xtream-json-api listening on http://localhost:${PORT}`);
  console.log(
    `xtream: ${cfg.host} as ${cfg.username}` +
      (cfg.proxyUrl ? ` (via residential proxy)` : "") +
      ` · bypass=${cfg.bypassMode}`,
  );
  console.log(`routes: /channels · /channel/:id · /groups · /stream/:id.m3u8 · /stream/:id.ts`);
});
