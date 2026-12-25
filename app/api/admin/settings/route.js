import {
  readAdminSettings,
  writeAdminSettings,
  resetConfig,
  resetCatalogue,
  corsHeaders,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const OUTPUTS = new Set(['m3u8', 'ts']);
const BYPASS_MODES = new Set(['off', 'auto', 'always']);

function toFlat(raw, env) {
  const account =
    raw.xtreamAccounts?.find((a) => a.id === raw.activeXtreamId) ||
    raw.xtreamAccounts?.[0] ||
    {};
  const proxy =
    raw.proxies?.find((p) => p.id === raw.activeProxyId) || raw.proxies?.[0] || {};
  return {
    xtream: {
      host: account.host || env.XTREAM_HOST || '',
      username: account.username || env.XTREAM_USERNAME || '',
      password: account.password || env.XTREAM_PASSWORD || '',
      output: (account.output || env.XTREAM_OUTPUT || 'm3u8').toLowerCase(),
    },
    proxy: {
      url: proxy.url || env.XTREAM_HTTP_PROXY || '',
    },
    streamSecret: raw.streamSecret || env.STREAM_SECRET || '',
    bypassMode: (raw.streamBypassProxyMode || env.STREAM_BYPASS_PROXY_MODE || 'auto').toLowerCase(),
  };
}

function toSettingsFile(flat, previous) {
  const nextSecret = (flat.streamSecret || '').trim() || previous.streamSecret || '';
  const bypassMode = BYPASS_MODES.has(flat.bypassMode) ? flat.bypassMode : 'auto';
  const output = OUTPUTS.has(flat.xtream?.output) ? flat.xtream.output : 'm3u8';

  const account = {
    id: 'primary',
    label: 'Primary',
    host: String(flat.xtream?.host || '').replace(/\/+$/, ''),
    username: String(flat.xtream?.username || ''),
    password: String(flat.xtream?.password || ''),
    output,
  };
  const proxy = {
    id: 'res',
    label: 'Residential',
    url: String(flat.proxy?.url || '').trim(),
  };

  return {
    ...previous,
    activeXtreamId: 'primary',
    xtreamAccounts: [account],
    activeProxyId: 'res',
    proxies: [proxy],
    streamSecret: nextSecret,
    streamBypassProxyMode: bypassMode,
  };
}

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

export async function GET() {
  const raw = readAdminSettings();
  const flat = toFlat(raw, process.env);
  return response({
    settings: flat,
    settingsFilePath: process.env.ADMIN_SETTINGS_PATH || 'admin-settings.json',
  });
}

export async function PUT(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return response({ error: 'Invalid JSON body.' }, 400);
  }
  if (!body || typeof body !== 'object') {
    return response({ error: 'Body must be an object.' }, 400);
  }
  if (!body.xtream?.host || !body.xtream?.username || !body.xtream?.password) {
    return response(
      { error: 'xtream.host, xtream.username and xtream.password are all required.' },
      400,
    );
  }
  const previous = readAdminSettings();
  const next = toSettingsFile(body, previous);
  try {
    writeAdminSettings(next);
  } catch (err) {
    return response({ error: `Could not write settings: ${err?.message || err}` }, 500);
  }
  resetConfig();
  resetCatalogue();
  return response({ ok: true, settings: toFlat(next, process.env) });
}
