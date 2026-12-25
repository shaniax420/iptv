import {
  loadCatalogue,
  MissingConfigError,
  json,
  missingConfigResponse,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const { list } = await loadCatalogue();
    const counts = new Map();
    for (const c of list) counts.set(c.group, (counts.get(c.group) ?? 0) + 1);
    const groups = [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
    return json({ total: list.length, groups });
  } catch (err) {
    if (err instanceof MissingConfigError) return missingConfigResponse(err);
    return json({ error: err?.message || String(err) }, 500);
  }
}
