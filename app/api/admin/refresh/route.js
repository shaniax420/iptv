import {
  loadCatalogue,
  resetCatalogue,
  MissingConfigError,
  corsHeaders,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
    },
  });
}

export async function POST() {
  resetCatalogue();
  try {
    const { list } = await loadCatalogue();
    return response({
      ok: true,
      refreshed: true,
      channelCount: list.length,
      loadedAt: Date.now(),
    });
  } catch (err) {
    if (err instanceof MissingConfigError) return response({ error: err.message }, 503);
    return response({ ok: false, error: err?.message || String(err) }, 502);
  }
}
