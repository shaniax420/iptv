import { corsHeaders } from '@/lib/xtream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  const url = new URL(request.url);
  const id = (url.searchParams.get('id') || '').trim();
  const safeId = id.replace(/[^a-zA-Z0-9_.-]/g, '');

  const html = `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Player</title>
<style>
  html,body{margin:0;background:#000;height:100%;overflow:hidden;font-family:system-ui,sans-serif;color:#fff}
  video{width:100%;height:100%;object-fit:contain;background:#000}
  .err{position:absolute;inset:0;display:grid;place-items:center;padding:1rem;text-align:center;font-size:14px;background:rgba(0,0,0,0.75)}
</style>
</head><body>
<video id="v" controls autoplay playsinline muted></video>
<div id="err" class="err" style="display:none"></div>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
<script>
  var id = ${JSON.stringify(safeId)};
  var src = "/stream/" + id + ".m3u8";
  var video = document.getElementById("v");
  var errEl = document.getElementById("err");
  var reloadCount = 0;
  var MAX_RELOADS = 5;

  function fail(msg){errEl.textContent=msg;errEl.style.display="grid";}
  function info(msg){errEl.textContent=msg;errEl.style.display="grid";}
  function clearInfo(){errEl.style.display="none";}

  function startHls(){
    if(!window.Hls || !Hls.isSupported()){
      if(video.canPlayType("application/vnd.apple.mpegurl")){
        video.src = src;
      } else {
        fail("HLS not supported in this browser.");
      }
      return;
    }
    var hls = new Hls({
      lowLatencyMode: true,
      liveDurationInfinity: true,
      backBufferLength: 30,
      maxBufferLength: 20,
      manifestLoadingTimeOut: 15000,
      manifestLoadingMaxRetry: 2,
      levelLoadingTimeOut: 15000,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 4,
    });
    window.__hls = hls;
    hls.loadSource(src);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, function(){ clearInfo(); video.play().catch(function(){}); });
    hls.on(Hls.Events.ERROR, function(_e, d){
      if(!d.fatal) return;
      if(d.type === Hls.ErrorTypes.NETWORK_ERROR){
        info("Network issue, retrying…");
        try { hls.startLoad(); } catch(e){}
        return;
      }
      if(d.type === Hls.ErrorTypes.MEDIA_ERROR){
        info("Media glitch, recovering…");
        try { hls.recoverMediaError(); } catch(e){}
        return;
      }
      try { hls.destroy(); } catch(e){}
      if(reloadCount < MAX_RELOADS){
        reloadCount++;
        info("Reconnecting ("+reloadCount+"/"+MAX_RELOADS+")…");
        setTimeout(startHls, 2000);
      } else {
        fail("Playback failed: "+(d.details || d.type));
      }
    });
  }

  if(!id){ fail("No channel id. Use /embed?id=<channel-id>"); }
  else { startHls(); }
</script>
</body></html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
    },
  });
}
