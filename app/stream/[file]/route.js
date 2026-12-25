import {
  getConfig,
  loadCatalogue,
  buildStreamUrl,
  proxiedFetch,
  rewritePlaylist,
  corsHeaders,
  MissingConfigError,
  json,
  missingConfigResponse,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request, { params }) {
  try {
    const { file } = await params;
    const match = /^(.+)\.(m3u8|ts)$/.exec(file);
    if (!match) return json({ error: `Invalid stream path: ${file}` }, 404);
    const id = decodeURIComponent(match[1]);
    const ext = match[2];

    const { idToStream } = await loadCatalogue();
    const c = idToStream.get(id);
    if (!c) return json({ error: 'Channel not found.' }, 404);

    const cfg = getConfig();
    const upstream = buildStreamUrl(c.streamId, ext);

    if (ext === 'm3u8') {
      const upstreamRes = await proxiedFetch(upstream, {
        proxyUrl: cfg.proxyUrl,
        signal: request.signal,
      });
      if (!upstreamRes.ok) {
        return json({ error: `Upstream HTTP ${upstreamRes.status}` }, 502);
      }
      const finalUrl = upstreamRes.url || upstream;
      const body = await upstreamRes.text();
      const rewritten = rewritePlaylist(body, finalUrl);
      return new Response(rewritten, {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-store',
          ...corsHeaders(),
        },
      });
    }

    // ext === 'ts' — continuous MPEG-TS relay through the proxy.
    const upstreamRes = await proxiedFetch(upstream, {
      proxyUrl: cfg.proxyUrl,
      signal: request.signal,
    });
    if (!upstreamRes.ok || !upstreamRes.body) {
      return json({ error: `Upstream HTTP ${upstreamRes.status}` }, 502);
    }
    const headers = {
      'Content-Type': upstreamRes.headers.get('content-type') || 'video/mp2t',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
    };
    const len = upstreamRes.headers.get('content-length');
    if (len) headers['Content-Length'] = len;
    return new Response(upstreamRes.body, { status: 200, headers });
  } catch (err) {
    if (err instanceof MissingConfigError) return missingConfigResponse(err);
    return json({ error: err?.message || String(err) }, 500);
  }
}
