# Xtream JSON API + HLS Streaming Gateway (Next.js)

Next.js (App Router, Node runtime) app that:

1. **JSON API** — lists channels, groups and single-channel info from an Xtream Codes account.
2. **HLS gateway** — gives every channel a plain `.m3u8` URL that works in *any* HLS player on *any* website. Upstream is fetched through your residential proxy so Xtream sees a residential IP; the signed playlist hides the real Xtream URL from your viewers.

Built for one-click deploy to **Coolify** (or anything that runs a Dockerfile).

## Routes

### JSON

| Method | Path | Description |
| --- | --- | --- |
| GET | `/` or `/health` or `/healthz` | Server + cache status |
| GET | `/channels` | All channels as JSON |
| GET | `/channels?q=sports` | Case-insensitive name filter |
| GET | `/channels?group=News` | Exact group filter |
| GET | `/channels?limit=50&offset=100` | Pagination |
| GET | `/channel/:id` | Single channel info |
| GET | `/groups` | Group names + channel counts |

### Streaming

| Method | Path | Description |
| --- | --- | --- |
| GET | `/stream/:id.m3u8` | **Give this URL to any HLS player.** Signed, rewritten playlist. |
| GET | `/stream/:id.ts` | MPEG-TS continuous relay (uses proxy bandwidth continuously). |
| GET | `/p?u=&e=&s=` | Internal signed proxy for segments + nested playlists (called by the player, not you). |
| GET | `/embed?id=:id` | Self-contained iframe-ready player page. |

### Admin

All `/admin*` and `/api/admin/*` routes require HTTP Basic Auth (see `ADMIN_USERNAME` / `ADMIN_PASSWORD`).

| Method | Path | Description |
| --- | --- | --- |
| GET | `/admin` | Simple HTML form to edit Xtream + proxy settings. |
| GET | `/api/admin/settings` | Current settings as flat JSON. |
| PUT | `/api/admin/settings` | Update settings; writes to `admin-settings.json` and clears caches. |
| POST | `/api/admin/test-proxy` | Test proxy connectivity. Body `{proxyUrl?, testUrl?}`: omit `proxyUrl` to use active config, pass `""` for a direct (no-proxy) test, or supply a specific one. |
| POST | `/api/admin/refresh` | Force a catalogue reload from upstream. Returns `{ok, channelCount}`. |

Set `ADMIN_PASSWORD` (and optionally `ADMIN_USERNAME`, default `admin`) to enable the panel. With `ADMIN_PASSWORD` unset the panel returns 503.

CORS is wide open — `Access-Control-Allow-Origin: *` on every response, so embeds work cross-origin.

## Run locally

```bash
npm install
cp .env.example .env.local   # fill in XTREAM_HOST / XTREAM_USERNAME / XTREAM_PASSWORD
npm run dev                  # http://localhost:3000
```

Production build:

```bash
npm run build
npm start
```

## Configure

Credentials are read from **one** of these sources, in priority order:

### 1. `admin-settings.json`

Copy `admin-settings.example.json` → `admin-settings.json` and fill it in. On Coolify, mount a persistent volume at `/data` and keep the file there (`ADMIN_SETTINGS_PATH=/data/admin-settings.json` is the default inside the container).

### 2. `ADMIN_SETTINGS_PATH` env var

Point to any readable JSON file; same shape as `admin-settings.example.json`.

### 3. Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `XTREAM_HOST` | — | Xtream URL (no trailing slash) |
| `XTREAM_USERNAME` | — | Xtream username |
| `XTREAM_PASSWORD` | — | Xtream password |
| `XTREAM_OUTPUT` | `m3u8` | `m3u8` (HLS) or `ts` |
| `XTREAM_HTTP_PROXY` | — | Residential forward proxy |
| `STREAM_SECRET` | auto-generated | HMAC secret for signed segment URLs (persisted to the settings file) |
| `STREAM_BYPASS_PROXY_MODE` | `auto` | `off` / `auto` / `always` |
| `ADMIN_SETTINGS_PATH` | `/data/admin-settings.json` (in Docker) | Settings file path |
| `PORT` | `3001` (Docker) | Listen port |

### Stream bypass modes

Residential proxy bandwidth is usually expensive. The gateway decides per-request whether to route through it:

- **`off`** — everything goes through the proxy. Safest, highest bandwidth cost.
- **`auto`** (default) — manifests + Xtream auth go through proxy (so segments are authorised on a residential IP). Segments whose host *differs* from the Xtream origin (CDN offload) skip the proxy.
- **`always`** — only the initial playlist goes through proxy. Segments always skip it. Only works when the Xtream provider doesn't IP-lock segments.

## Deploy to Coolify

1. **New Resource → Public Repository** (or private via GitHub App) pointing at this repo.
2. **Build Pack: Dockerfile.** Coolify auto-detects the `Dockerfile` at the repo root.
3. **Port:** `3001` (`PORT` is set in the Dockerfile; you can override via env).
4. **Persistent Storage:** mount a volume at `/data` so `admin-settings.json` and the generated `STREAM_SECRET` survive redeploys.
5. **Environment variables:** either set `XTREAM_HOST` / `XTREAM_USERNAME` / `XTREAM_PASSWORD`, or drop `admin-settings.json` into the mounted `/data` volume.
6. **Healthcheck:** already defined in the Dockerfile — `GET /healthz`.
7. **Deploy.** Coolify builds, runs, and hands you a URL.

For HTTPS, let Coolify's Traefik terminate TLS — nothing to do inside the container.

## Playing in any website

**1. Fetch the channel list:**

```bash
curl https://your-api.example.com/channels?q=ary
```

```json
{
  "items": [
    {
      "id": "ary-news-12345",
      "name": "ARY News",
      "group": "PK News",
      "logo": "https://.../logo.png",
      "streamUrl": "/stream/ary-news-12345.m3u8",
      "tsStreamUrl": "/stream/ary-news-12345.ts"
    }
  ]
}
```

**2. Embed anywhere with any HLS player** — hls.js, video.js, JW Player, Safari native, etc. Point them at `/stream/:id.m3u8`.

### Iframe (quick and dirty)

```html
<iframe src="https://your-api.example.com/embed?id=ary-news-12345"
        allowfullscreen style="width:100%;aspect-ratio:16/9;border:0"></iframe>
```

## How the streaming works

```
Viewer's browser        Your Next.js app          Residential proxy       Xtream server
    │                        │                           │                      │
    │  GET /stream/X.m3u8 ──>│                           │                      │
    │                        │  fetch X.m3u8 via proxy ─>│──────────────────── >│
    │                        │<── playlist with real URLs ─────────────────── ──│
    │                        │                                                  │
    │                        │  rewrite each URL to /p?u=<signed>               │
    │<── rewritten playlist ─│                                                  │
    │                                                                           │
    │  GET /p?u=segment1 ───>│                                                  │
    │                        │  bypass proxy (CDN) ─────────────────────────── >│
    │                        │<── segment bytes ─────────────────────────────── │
    │<── segment bytes ──────│                                                  │
```

- **Residential IP shown to Xtream**: always, because the first playlist request goes through the proxy.
- **Real Xtream URL hidden from viewer**: every URL in the playlist is replaced with a signed `/p?u=...&e=...&s=...` pointing back at your gateway.
- **Signed URLs**: HMAC-SHA256 with a 1-hour expiry. Rotating `STREAM_SECRET` invalidates all live playback links instantly.
- **No viewer auth** — anyone who knows a channel ID can stream. Put a reverse proxy with basic auth or an API-key check in front if you need to lock it down. Coolify can put basic auth in front via Traefik middleware.

## Notes

- Catalogue is cached in-memory for 6 hours. Restart to force a refresh.
- `STREAM_SECRET` auto-generates on first run and is saved to the settings file so signed URLs survive restarts. Set your own in env/JSON to share it across replicas.
- `/stream/:id.m3u8` is the preferred route. The `.ts` route relays raw MPEG-TS continuously through the proxy — simpler to embed but burns proxy bandwidth for every byte.
- The repo may still contain a legacy `server.mjs` from the plain-Node version. It is no longer used — the Next.js build (`next build` + `next start`, or the standalone `server.js` the Dockerfile produces) is the only entry point. Delete it or run `git rm server.mjs` when you're ready.

## License

MIT
