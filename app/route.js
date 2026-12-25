import {
  getConfig,
  catalogueCached,
  MissingConfigError,
  json,
  missingConfigResponse,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const cfg = getConfig();
    let xtreamHost = cfg.host;
    try {
      const u = new URL(cfg.host);
      xtreamHost = `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
    } catch { /* fall through with raw host */ }
    return json({
      ok: true,
      xtreamHost,
      viaProxy: Boolean(cfg.proxyUrl),
      bypassMode: cfg.bypassMode,
      cached: catalogueCached(),
      routes: [
        '/health',
        '/healthz',
        '/channels',
        '/channel/:id',
        '/groups',
        '/stream/:id.m3u8',
        '/stream/:id.ts',
        '/embed?id=:id',
        '/api/admin/settings',
        '/api/admin/test-proxy',
        '/api/admin/refresh',
      ],
    });
  } catch (err) {
    if (err instanceof MissingConfigError) return missingConfigResponse(err);
    return json({ error: err?.message || String(err) }, 500);
  }
}
