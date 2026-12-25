import {
  getConfig,
  proxiedFetch,
  verifySignedUrl,
  rewritePlaylist,
  looksLikeM3u8Url,
  isPlaylistContentType,
  shouldBypassProxy,
  corsHeaders,
  MissingConfigError,
  text,
  json,
  missingConfigResponse,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const cfg = getConfig();
    const url = new URL(request.url);
    const upstream = verifySignedUrl(
      url.searchParams.get('u'),
      url.searchParams.get('e'),
      url.searchParams.get('s'),
    );
    if (!upstream) return text('Invalid or expired signed URL', 403);

    const isPlaylistRequest = looksLikeM3u8Url(upstream);
    const bypass = shouldBypassProxy(upstream, { isPlaylistRequest });
    const effectiveProxy = bypass ? null : cfg.proxyUrl;

    const upstreamHeaders = {};
    const range = request.headers.get('range');
    if (range) upstreamHeaders.Range = range;

    let upstreamRes;
    try {
      upstreamRes = await proxiedFetch(upstream, {
        proxyUrl: effectiveProxy,
        headers: upstreamHeaders,
        signal: request.signal,
      });
    } catch (err) {
      return text(`Upstream fetch failed: ${err?.message || err}`, 502);
    }

    const upstreamType = upstreamRes.headers.get('content-type') || '';
    const treatAsPlaylist = isPlaylistRequest || isPlaylistContentType(upstreamType);

    if (treatAsPlaylist) {
      if (!upstreamRes.ok) {
        return text(`Upstream playlist HTTP ${upstreamRes.status}`, 502);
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

    const outHeaders = {
      'Content-Type': upstreamType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=5',
      ...corsHeaders(),
    };
    const len = upstreamRes.headers.get('content-length');
    if (len) outHeaders['Content-Length'] = len;
    const cr = upstreamRes.headers.get('content-range');
    if (cr) outHeaders['Content-Range'] = cr;

    return new Response(upstreamRes.body, { status: upstreamRes.status, headers: outHeaders });
  } catch (err) {
    if (err instanceof MissingConfigError) return missingConfigResponse(err);
    return json({ error: err?.message || String(err) }, 500);
  }
}
