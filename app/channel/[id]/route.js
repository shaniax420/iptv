import {
  loadCatalogue,
  buildStreamUrl,
  MissingConfigError,
  json,
  missingConfigResponse,
} from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_request, { params }) {
  try {
    const { id } = await params;
    const { idToStream } = await loadCatalogue();
    const c = idToStream.get(id);
    if (!c) return json({ error: 'Channel not found.' }, 404);
    return json({
      id: c.id,
      name: c.name,
      group: c.group,
      logo: c.logo,
      streamUrl: `/stream/${c.id}.m3u8`,
      tsStreamUrl: `/stream/${c.id}.ts`,
      directXtreamM3u8: buildStreamUrl(c.streamId, 'm3u8'),
      directXtreamTs: buildStreamUrl(c.streamId, 'ts'),
    });
  } catch (err) {
    if (err instanceof MissingConfigError) return missingConfigResponse(err);
    return json({ error: err?.message || String(err) }, 500);
  }
}
