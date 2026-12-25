// Shared Xtream logic: config, proxy-aware fetch, catalogue cache,
// signed-URL helpers, and HLS playlist rewriter. Imported by every
// route handler under /app.

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { connect as netConnect } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// =============================================================================
// Config — lazy, throws MissingConfigError so routes can answer 503 instead of
// crashing the Next.js server at build/boot.
// =============================================================================
export class MissingConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissingConfigError';
  }
}

let cfgCache = null;

export function getConfig() {
  if (cfgCache) return cfgCache;
  cfgCache = loadConfig();
  return cfgCache;
}

export function peekConfig() {
  return cfgCache;
}

export function resetConfig() {
  cfgCache = null;
}

export function adminSettingsPath() {
  return resolve((process.env.ADMIN_SETTINGS_PATH || 'admin-settings.json').trim());
}

export function readAdminSettings() {
  const path = adminSettingsPath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return {};
  }
}

export function writeAdminSettings(next) {
  const path = adminSettingsPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    /* ignore */
  }
  writeFileSync(path, JSON.stringify(next, null, 2));
}

function loadConfig() {
  const path = (process.env.ADMIN_SETTINGS_PATH || 'admin-settings.json').trim();
  const absPath = resolve(path);

  let host = (process.env.XTREAM_HOST || '').replace(/\/+$/, '');
  let username = process.env.XTREAM_USERNAME || '';
  let password = process.env.XTREAM_PASSWORD || '';
  let output = (process.env.XTREAM_OUTPUT || 'm3u8').toLowerCase();
  let proxyUrl = process.env.XTREAM_HTTP_PROXY?.trim() || null;
  let streamSecret = process.env.STREAM_SECRET?.trim() || '';
  let bypassMode = (process.env.STREAM_BYPASS_PROXY_MODE || 'auto').toLowerCase();

  const settingsFileExists = existsSync(absPath);
  let settingsRaw = null;

  if (settingsFileExists) {
    try {
      settingsRaw = JSON.parse(readFileSync(absPath, 'utf-8'));
      const acc = settingsRaw.xtreamAccounts?.find((a) => a.id === settingsRaw.activeXtreamId);
      if (acc) {
        host = (acc.host || host).replace(/\/+$/, '');
        username = acc.username || username;
        password = acc.password || password;
        output = (acc.output || output).toLowerCase();
      }
      const prof = settingsRaw.proxies?.find((p) => p.id === settingsRaw.activeProxyId);
      if (prof?.url) proxyUrl = prof.url;
      if (settingsRaw.streamSecret) streamSecret = settingsRaw.streamSecret;
      if (settingsRaw.streamBypassProxyMode) bypassMode = settingsRaw.streamBypassProxyMode;
    } catch (err) {
      console.error(`[xtream] Could not parse ${absPath}: ${err.message}`);
    }
  }

  if (!host || !username || !password) {
    throw new MissingConfigError(
      'Missing Xtream credentials. Set XTREAM_HOST / XTREAM_USERNAME / XTREAM_PASSWORD, ' +
        'or mount an admin-settings.json at ADMIN_SETTINGS_PATH (default /data/admin-settings.json).',
    );
  }

  if (!streamSecret) {
    streamSecret = randomBytes(32).toString('hex');
    try {
      const next = settingsRaw ?? {};
      next.streamSecret = streamSecret;
      try {
        mkdirSync(dirname(absPath), { recursive: true });
      } catch {
        /* ignore */
      }
      writeFileSync(absPath, JSON.stringify(next, null, 2));
      console.log(`[xtream] Generated STREAM_SECRET, saved to ${absPath}`);
    } catch (err) {
      console.warn(
        `[xtream] Could not persist generated STREAM_SECRET to ${absPath}: ${err.message}. ` +
          'Signed URLs will be invalidated on restart.',
      );
    }
  }

  return { host, username, password, output, proxyUrl, streamSecret, bypassMode };
}

// =============================================================================
// Proxy-aware fetch (HTTP + HTTPS via CONNECT)
// =============================================================================
function openConnectTunnel(proxyHost, proxyPort, targetHost, targetPort, authHeader, timeoutMs = 15000) {
  return new Promise((resolveFn, rejectFn) => {
    let settled = false;
    const sock = netConnect(proxyPort, proxyHost);
    const to = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock.destroy(new Error('Proxy CONNECT timeout')); } catch { /* ignore */ }
      rejectFn(new Error(`Proxy CONNECT timeout after ${timeoutMs}ms to ${proxyHost}:${proxyPort}`));
    }, timeoutMs);
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(to);
      if (err) {
        try { sock.destroy(); } catch { /* ignore */ }
        rejectFn(err);
      } else {
        resolveFn(value);
      }
    };
    sock.once('error', (err) => done(err));
    sock.once('close', () => done(new Error('Proxy socket closed before CONNECT completed')));
    sock.once('connect', () => {
      let req = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`;
      if (authHeader) req += `Proxy-Authorization: ${authHeader}\r\n`;
      req += 'Proxy-Connection: Keep-Alive\r\n\r\n';
      sock.write(req);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (buf.length > 16384) {
          sock.removeListener('data', onData);
          done(new Error('Proxy CONNECT response too large (headers > 16KB)'));
        }
        return;
      }
      sock.removeListener('data', onData);
      const statusLine = buf.subarray(0, idx).toString('latin1').split('\r\n')[0] || '';
      if (!/^HTTP\/1\.\d\s+200\b/i.test(statusLine)) {
        done(new Error(`Proxy CONNECT failed: ${statusLine}`));
        return;
      }
      const leftover = buf.subarray(idx + 4);
      if (leftover.length > 0) sock.unshift(leftover);
      done(null, sock);
    };
    sock.on('data', onData);
  });
}

export async function proxiedFetch(url, { proxyUrl, headers = {}, signal, timeoutMs = 20000 } = {}) {
  const baseHeaders = { 'User-Agent': 'xtream-json-api/2.0', Accept: '*/*', ...headers };

  if (!proxyUrl) {
    if (signal) {
      return fetch(url, { headers: baseHeaders, redirect: 'follow', signal });
    }
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(new Error(`Fetch timeout ${timeoutMs}ms`)), timeoutMs);
    try {
      const res = await fetch(url, { headers: baseHeaders, redirect: 'follow', signal: ac.signal });
      return res;
    } finally {
      clearTimeout(to);
    }
  }

  const px = new URL(proxyUrl);
  const proxyHost = px.hostname;
  const proxyPort = Number(px.port) || 80;
  const authHeader =
    px.username || px.password
      ? 'Basic ' +
        Buffer.from(
          `${decodeURIComponent(px.username)}:${decodeURIComponent(px.password)}`,
        ).toString('base64')
      : null;

  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  let socket;
  let tunnelSocket;
  if (isHttps) {
    tunnelSocket = await openConnectTunnel(
      proxyHost,
      proxyPort,
      target.hostname,
      Number(target.port) || 443,
      authHeader,
      timeoutMs,
    );
    socket = tlsConnect({ socket: tunnelSocket, servername: target.hostname });
    socket.once('error', () => { try { tunnelSocket.destroy(); } catch { /* ignore */ } });
  }

  return new Promise((resolveFn, rejectFn) => {
    let settled = false;
    const settle = (fn, arg) => { if (settled) return; settled = true; fn(arg); };

    const req = isHttps
      ? httpsRequest(
          {
            hostname: target.hostname,
            port: Number(target.port) || 443,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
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
            method: 'GET',
            headers: {
              ...baseHeaders,
              Host: target.host,
              ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
            },
          },
          handleResponse,
        );

    const timeoutHandle = setTimeout(() => {
      try { req.destroy(new Error(`Upstream request timeout after ${timeoutMs}ms`)); } catch { /* ignore */ }
      if (isHttps) { try { socket?.destroy(); } catch { /* ignore */ } try { tunnelSocket?.destroy(); } catch { /* ignore */ } }
    }, timeoutMs);

    const abort = () => {
      clearTimeout(timeoutHandle);
      try { req.destroy(new Error('aborted')); } catch { /* ignore */ }
      if (isHttps) { try { socket?.destroy(); } catch { /* ignore */ } try { tunnelSocket?.destroy(); } catch { /* ignore */ } }
    };
    if (signal) {
      if (signal.aborted) { abort(); return settle(rejectFn, new Error('aborted')); }
      signal.addEventListener('abort', abort, { once: true });
    }

    function handleResponse(res) {
      clearTimeout(timeoutHandle);
      const outHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x));
        else outHeaders.set(k, v);
      }
      const webStream = Readable.toWeb(res);
      settle(resolveFn,
        new Response(webStream, {
          status: res.statusCode || 502,
          statusText: res.statusMessage || '',
          headers: outHeaders,
        }),
      );
    }

    req.on('error', (err) => {
      clearTimeout(timeoutHandle);
      if (isHttps) { try { socket?.destroy(); } catch { /* ignore */ } try { tunnelSocket?.destroy(); } catch { /* ignore */ } }
      settle(rejectFn, err);
    });
    req.end();
  });
}

// =============================================================================
// Catalogue (in-memory, 6h)
// =============================================================================
let cache = null;
let loader = null;

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function buildStreamUrl(streamId, ext) {
  const cfg = getConfig();
  return `${cfg.host}/live/${cfg.username}/${cfg.password}/${streamId}.${ext}`;
}

let cacheExpiryTimer = null;

export async function loadCatalogue() {
  const cfg = getConfig();
  if (cache) return cache;
  if (!loader) {
    loader = (async () => {
      const api = (action) =>
        `${cfg.host}/player_api.php?username=${encodeURIComponent(cfg.username)}` +
        `&password=${encodeURIComponent(cfg.password)}&action=${action}`;
      const [sRes, cRes] = await Promise.all([
        proxiedFetch(api('get_live_streams'), { proxyUrl: cfg.proxyUrl, timeoutMs: 30000 }),
        proxiedFetch(api('get_live_categories'), { proxyUrl: cfg.proxyUrl, timeoutMs: 30000 }),
      ]);
      if (!sRes.ok) throw new Error(`get_live_streams HTTP ${sRes.status}`);
      let streams;
      try {
        streams = await sRes.json();
      } catch (err) {
        throw new Error(`get_live_streams parse failed: ${err.message}. Check XTREAM_HOST/credentials.`);
      }
      if (!Array.isArray(streams)) {
        throw new Error('get_live_streams did not return an array. Credentials likely rejected by upstream.');
      }
      const cats = cRes.ok ? await cRes.json().catch(() => []) : [];
      const catName = new Map();
      for (const c of cats || []) catName.set(String(c.category_id), String(c.category_name || ''));
      const list = [];
      const idToStream = new Map();
      const seen = new Set();
      for (const s of streams) {
        if (!s?.stream_id || !s?.name) continue;
        const name = String(s.name).trim();
        let id = `${slugify(name)}-${s.stream_id}` || `ch-${s.stream_id}`;
        if (seen.has(id)) id = `ch-${s.stream_id}`;
        seen.add(id);
        const record = {
          id,
          streamId: s.stream_id,
          name,
          group: catName.get(String(s.category_id)) || 'Uncategorised',
          logo: s.stream_icon || null,
        };
        list.push(record);
        idToStream.set(id, record);
      }
      cache = { list, idToStream, loadedAt: Date.now() };
      if (cacheExpiryTimer) clearTimeout(cacheExpiryTimer);
      cacheExpiryTimer = setTimeout(() => {
        cache = null;
        cacheExpiryTimer = null;
      }, 6 * 60 * 60 * 1000);
      cacheExpiryTimer.unref?.();
      return cache;
    })().finally(() => {
      loader = null;
    });
  }
  return loader;
}

export function catalogueCached() {
  return Boolean(cache);
}

export function resetCatalogue() {
  cache = null;
  loader = null;
  if (cacheExpiryTimer) {
    clearTimeout(cacheExpiryTimer);
    cacheExpiryTimer = null;
  }
}

export async function testProxy({ proxyUrl, testUrl, timeoutMs = 10000 } = {}) {
  const target = testUrl || 'http://api.ipify.org?format=json';
  const started = Date.now();
  try {
    const res = await proxiedFetch(target, { proxyUrl, timeoutMs });
    const elapsed = Date.now() - started;
    if (!res.ok) {
      try { res.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: false, status: res.status, elapsedMs: elapsed, error: `HTTP ${res.status}` };
    }
    let body = '';
    try {
      const text = await res.text();
      body = text.length > 500 ? text.slice(0, 500) + '…' : text;
    } catch { /* ignore */ }
    return { ok: true, status: res.status, elapsedMs: elapsed, body, viaProxy: Boolean(proxyUrl) };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: Date.now() - started,
      error: err?.message || String(err),
      viaProxy: Boolean(proxyUrl),
    };
  }
}

// =============================================================================
// Signed URLs (HMAC-SHA256, 32 hex chars)
// =============================================================================
function sign(payload) {
  const cfg = getConfig();
  return createHmac('sha256', cfg.streamSecret).update(payload).digest('hex').slice(0, 32);
}

export function signUpstreamUrl(upstreamUrl, ttlSeconds = 3600) {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const u = Buffer.from(upstreamUrl, 'utf-8').toString('base64url');
  const sig = sign(`${u}|${expiry}`);
  return `/p?u=${u}&e=${expiry}&s=${sig}`;
}

export function verifySignedUrl(u, e, s) {
  if (!u || !e || !s) return null;
  const expiry = Number(e);
  if (!expiry || expiry < Math.floor(Date.now() / 1000)) return null;
  const expectedSig = sign(`${u}|${e}`);
  const a = Buffer.from(s, 'utf-8');
  const b = Buffer.from(expectedSig, 'utf-8');
  if (a.length !== b.length) return null;
  if (!timingSafeEqual(a, b)) return null;
  try {
    return Buffer.from(u, 'base64url').toString('utf-8');
  } catch {
    return null;
  }
}

// =============================================================================
// HLS playlist rewriter
// =============================================================================
export function rewritePlaylist(playlistText, baseUrl) {
  const base = new URL(baseUrl);
  const useCrLf = playlistText.includes('\r\n');
  const lines = playlistText.split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const line = raw;
    if (line.startsWith('#')) {
      const rewritten = line.replace(/URI="([^"]+)"/g, (_m, uri) => {
        try {
          const abs = new URL(uri, base).toString();
          return `URI="${signUpstreamUrl(abs)}"`;
        } catch {
          return `URI="${uri}"`;
        }
      });
      out.push(rewritten);
    } else if (line.trim().length === 0) {
      out.push(line);
    } else {
      try {
        const abs = new URL(line.trim(), base).toString();
        out.push(signUpstreamUrl(abs));
      } catch {
        out.push(line);
      }
    }
  }
  return out.join(useCrLf ? '\r\n' : '\n');
}

export function isPlaylistContentType(ct = '') {
  const t = ct.toLowerCase();
  return t.includes('mpegurl') || t.includes('vnd.apple.mpegurl') || t.includes('x-mpegurl');
}

export function looksLikeM3u8Url(url) {
  try {
    const u = new URL(url);
    return u.pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

// Residential-proxy bypass — manifests go through proxy; segments on a
// different host (CDN offload) skip it.
export function shouldBypassProxy(upstreamUrl, { isPlaylistRequest }) {
  const cfg = getConfig();
  if (cfg.bypassMode === 'off') return false;
  if (cfg.bypassMode === 'always') return !isPlaylistRequest;
  try {
    const xtream = new URL(cfg.host);
    const target = new URL(upstreamUrl);
    if (isPlaylistRequest) return false;
    const xtreamOrigin = `${xtream.hostname}:${xtream.port || (xtream.protocol === 'https:' ? '443' : '80')}`;
    const targetOrigin = `${target.hostname}:${target.port || (target.protocol === 'https:' ? '443' : '80')}`;
    return targetOrigin !== xtreamOrigin;
  } catch {
    return false;
  }
}

// =============================================================================
// Response helpers
// =============================================================================
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
};

export function corsHeaders() {
  return { ...CORS };
}

export function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
      ...extra,
    },
  });
}

export function text(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
      ...extra,
    },
  });
}

export function missingConfigResponse(err) {
  return json({ error: err.message }, 503);
}
