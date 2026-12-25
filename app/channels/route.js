import {
  loadCatalogue,
  MissingConfigError,
  json,
  missingConfigResponse,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const { list } = await loadCatalogue();
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    const group = url.searchParams.get('group') || '';
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
    const limit = Math.min(10_000, Math.max(1, Number(url.searchParams.get('limit') || 1000)));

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

    return json({ total: filtered.length, offset, limit, items });
  } catch (err) {
    if (err instanceof MissingConfigError) return missingConfigResponse(err);
    return json({ error: err?.message || String(err) }, 500);
  }
}
