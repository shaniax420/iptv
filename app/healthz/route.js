import {
  peekConfig,
  catalogueCached,
  corsHeaders,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const cfg = peekConfig();
  const body = {
    ok: true,
    alive: true,
    configured: Boolean(cfg),
    cached: catalogueCached(),
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
    },
  });
}
