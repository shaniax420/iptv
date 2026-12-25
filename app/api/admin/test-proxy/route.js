import {
  getConfig,
  testProxy,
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

async function run(request) {
  let proxyUrl; // undefined = use config, '' = test direct, string = test given proxy
  let testUrl = null;

  if (request.method === 'POST') {
    try {
      const body = await request.json();
      if (typeof body?.proxyUrl === 'string') proxyUrl = body.proxyUrl.trim();
      if (typeof body?.testUrl === 'string') testUrl = body.testUrl.trim() || null;
    } catch {
      /* no body = use active config */
    }
  }

  if (proxyUrl === undefined) {
    try {
      const cfg = getConfig();
      proxyUrl = cfg.proxyUrl || '';
    } catch (err) {
      if (err instanceof MissingConfigError) return response({ error: err.message }, 503);
      throw err;
    }
  }

  const result = await testProxy({ proxyUrl: proxyUrl || null, testUrl });
  return response(result, result.ok ? 200 : 502);
}

export async function POST(request) {
  return run(request);
}

export async function GET(request) {
  return run(request);
}
