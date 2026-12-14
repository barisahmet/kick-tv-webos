'use strict';
/* Live previews (Settings, off by default, experimental): once the highlight lands on
   a channel, its preview card plays the stream instead of a still frame. Moving on
   stops it outright: requests aborted, decoder closed, frames released.

   The TV plays one media element at a time. A second <video> made the OS pause the
   main stream, and it stayed paused (measured 2026-12-09; LG's FAQ says the same). So
   this never touches the media pipeline: it reads one small rendition of the stream
   (MPEG-TS), takes the H.264 out of the segments itself, decodes it in software with
   WebCodecs and draws the frames on the card's canvas. No sound.

   The option only shows where the browser offers a software H.264 decoder. */
var LIVE_PREVIEW_FPS = 15;          // low is fine for a preview, and it spares the GPU
var LIVE_PREVIEW_BUFFER_US = 5e6;   // fetch the next segment once less than this is waiting
var livePreviewSupport = null;      // null until checked, then true or false
var livePreviewSessionOff = false;  // set if the main stream paused as a preview started
(function checkLivePreviewSupport() {
  if (typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function' || !window.fetch) {
    livePreviewSupport = false;
    return;
  }
  try {
    VideoDecoder.isConfigSupported({ codec: 'avc1.4D401F', hardwareAcceleration: 'prefer-software' })
      .then(function (r) { livePreviewSupport = !!(r && r.supported); }, function () { livePreviewSupport = false; });
  } catch (e) { livePreviewSupport = false; }
})();
function livePreviewsOn() {
  return livePreviewSupport === true && settings.livePreviews === true && !livePreviewSessionOff;
}

// The rendition to decode: the smallest H.264 one at least as tall as the card is on
// screen, counted in the page's own pixels (the layout is 1080 tall), or the tallest
// there is if none reaches it. For the 240px card that is 360p. The TV rasterises the
// page at devicePixelRatio 2, but decoding for that (480p) held only ~10 fps on the TV
// against a steady 15 at 360p (measured 2026-12-10), for no difference at card size.
function pickPreviewVariant(text, base, minHeight) {
  var lines = String(text || '').split(/\r?\n/), all = [];
  for (var i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
    var res = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]);
    var codecs = /CODECS="([^"]*)"/.exec(lines[i]);
    var avc = codecs ? /avc1\.[0-9A-Fa-f]{6}/.exec(codecs[1]) : null;
    if (!res || (codecs && !avc)) continue;     // audio-only, or not H.264
    var uri = null;
    for (var j = i + 1; j < lines.length; j++) {
      var l = lines[j].trim();
      if (l && l[0] !== '#') { uri = l; break; }
    }
    if (uri) all.push({ url: new URL(uri, base).href, height: parseInt(res[2], 10), codec: avc ? avc[0] : 'avc1.4D401F' });
  }
  all.sort(function (a, b) { return a.height - b.height; });
  for (var k = 0; k < all.length; k++) if (all[k].height >= minHeight) return all[k];
  return all.length ? all[all.length - 1] : null;
}
// The card's height in page pixels (the canvas is sized in device pixels).
function livePreviewCardHeight() {
  return previewTargetSize().h / (window.devicePixelRatio || 1);
}
function parseMediaPlaylist(text, base) {
  var lines = String(text || '').split(/\r?\n/), out = { target: 4, segs: [], ended: false }, seq = 0;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (!l) continue;
    if (l.indexOf('#EXT-X-TARGETDURATION:') === 0) out.target = parseFloat(l.slice(22)) || 4;
    else if (l.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) seq = parseInt(l.slice(22), 10) || 0;
    else if (l === '#EXT-X-ENDLIST') out.ended = true;
    else if (l[0] !== '#') out.segs.push({ seq: seq + out.segs.length, url: new URL(l, base).href });
  }
  return out;
}
/* The H.264 access units of one MPEG-TS segment: { ts (microseconds), key, data }.
   Each PES packet on the video stream carries one access unit in Annex B form, with
   SPS/PPS in front of every IDR, so a decoder needs no separate description. */
function demuxTsVideo(b) {
  var pmtPid = -1, vPid = -1, aus = [], cur = null;
  function flush() {
    if (!cur) return;
    var len = 0, o = 0;
    for (var i = 0; i < cur.length; i++) len += cur[i].length;
    var pes = new Uint8Array(len);
    for (var k = 0; k < cur.length; k++) { pes.set(cur[k], o); o += cur[k].length; }
    cur = null;
    if (pes.length < 14 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1 || !(pes[7] & 0x80)) return;
    var pts = (pes[9] & 0x0e) * 536870912 + pes[10] * 4194304 + (pes[11] & 0xfe) * 16384 + pes[12] * 128 + ((pes[13] & 0xfe) >>> 1);
    var es = pes.subarray(9 + pes[8]), key = false;
    for (var n = 0; n + 3 < es.length; n++) {
      if (es[n] === 0 && es[n + 1] === 0 && es[n + 2] === 1) {
        if ((es[n + 3] & 0x1f) === 5) { key = true; break; }
        n += 2;
      }
    }
    aus.push({ ts: Math.round(pts * 100 / 9), key: key, data: es });
  }
  for (var p = 0; p + 188 <= b.length; p += 188) {
    if (b[p] !== 0x47) continue;
    var pusi = b[p + 1] & 0x40, pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2], afc = (b[p + 3] >> 4) & 3, off = p + 4;
    if (afc & 2) off += 1 + b[p + 4];
    if (!(afc & 1) || off >= p + 188) continue;
    if (pid === 0 && pusi) {
      off += 1 + b[off];
      var end = off + 3 + (((b[off + 1] & 0x0f) << 8) | b[off + 2]) - 4;
      for (var x = off + 8; x + 4 <= end; x += 4) if (((b[x] << 8) | b[x + 1]) !== 0) pmtPid = ((b[x + 2] & 0x1f) << 8) | b[x + 3];
    } else if (pid === pmtPid && pusi && vPid < 0) {
      off += 1 + b[off];
      var end2 = off + 3 + (((b[off + 1] & 0x0f) << 8) | b[off + 2]) - 4;
      for (var y = off + 12 + (((b[off + 10] & 0x0f) << 8) | b[off + 11]); y + 5 <= end2;) {
        if (b[y] === 0x1b) { vPid = ((b[y + 1] & 0x1f) << 8) | b[y + 2]; break; }
        y += 5 + (((b[y + 3] & 0x0f) << 8) | b[y + 4]);
      }
    } else if (pid === vPid) {
      if (pusi) { flush(); cur = []; }
      if (cur) cur.push(b.subarray(off, p + 188));
    }
  }
  flush();
  return aus;
}
// The channel's signed playback link: the preview lookup keeps one warm for every
// live channel, so this is normally instant. Returns a cancel function.
function livePreviewSource(slug, done) {
  var c = state.channels[slug];
  var known = previewPlaybackUrls[slug] || (c && c.playbackUrl);
  if (known && playbackUrlFresh(known)) { done(known); return function () {}; }
  var req = serviceGet('/api/v1/channels/' + encodeURIComponent(slug), function (err, raw) {
    var url = !err && raw && raw.livestream && raw.livestream.is_live && raw.playback_url;
    if (url) previewPlaybackUrls[slug] = url;
    done(url || null);
  }, { priority: 1 });
  return function () {
    if (typeof req === 'function') req();
    else if (req && req.cancel) req.cancel();
  };
}
/* Play `slug` on `card`'s canvas, starting now. `wanted()` is asked on every tick,
   and stop() ends everything. Nothing here touches the main <video>. */
function startLivePreview(slug, card, wanted) {
  var stopped = false, ctrl = new AbortController(), cancelSource = null;
  var dec = null, needKey = true, aus = [], frames = [], segQueue = [], segBusy = false;
  var variant = null, lastSeq = -1, misses = 0, pollTimer = null, tickTimer = null;
  var anchored = false, clockBase = 0, wallBase = 0;
  var main = document.getElementById('video'), configuredAt = 0, playing = state.current;
  function onMainPause() {
    // A software decoder should never take the main stream's decoder. If this TV does,
    // the live stream pauses right as the preview starts: stop, and leave live previews
    // off until the app restarts. Checked a moment later, so a channel switch (which
    // also pauses) does not count.
    if (state.vod || !configuredAt || Date.now() - configuredAt > 3000) return;
    setTimeout(function () {
      if (!stopped && main.paused && !state.vod && state.current === playing && wanted()) {
        livePreviewSessionOff = true;
        stop();
      }
    }, 300);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(pollTimer); clearTimeout(tickTimer);
    if (cancelSource) cancelSource();
    try { ctrl.abort(); } catch (e) {}
    if (main) main.removeEventListener('pause', onMainPause);
    if (dec && dec.state !== 'closed') { try { dec.close(); } catch (e) {} }
    frames.forEach(function (f) { f.close(); });
    frames = []; aus = []; segQueue = [];
    if (card._live) { card._live = false; card._frame = null; }   // the next present() redraws the still
  }
  function fetchOk(url, as) {
    return fetch(url, { signal: ctrl.signal }).then(function (r) {
      if (!r.ok) throw new Error('live preview HTTP ' + r.status);
      return as === 'text' ? r.text() : r.arrayBuffer();
    });
  }
  function buffered() {
    return aus.length ? aus[aus.length - 1].ts - aus[0].ts : 0;
  }
  function poll() {
    if (stopped) return;
    fetchOk(variant.url, 'text').then(function (txt) {
      if (stopped) return;
      var pl = parseMediaPlaylist(txt, variant.url);
      misses = 0;
      if (pl.segs.length) {
        // Start one segment behind the live edge, and jump there again if we fell off the list.
        if (lastSeq < pl.segs[0].seq - 1) lastSeq = pl.segs[Math.max(0, pl.segs.length - 2)].seq - 1;
        pl.segs.forEach(function (s) { if (s.seq > lastSeq) { segQueue.push(s); lastSeq = s.seq; } });
      }
      if (pl.ended) { if (!segQueue.length && !aus.length) stop(); }
      else pollTimer = setTimeout(poll, Math.max(1000, pl.target * 500));
      pump();
    }, retry(poll));
  }
  function retry(fn) {
    return function () {
      if (stopped) return;
      if (++misses > 3) { stop(); return; }
      pollTimer = setTimeout(fn, 1000);
    };
  }
  function pump() {
    if (stopped || segBusy || !segQueue.length || buffered() > LIVE_PREVIEW_BUFFER_US) return;
    var seg = segQueue.shift();
    segBusy = true;
    fetchOk(seg.url, 'buffer').then(function (buf) {
      segBusy = false;
      if (stopped) return;
      demuxTsVideo(new Uint8Array(buf)).forEach(function (au) {
        if (needKey && !au.key) return;        // a decoder must start on a keyframe
        needKey = false;
        aus.push(au);
      });
      pump();
    }, function () {
      segBusy = false;
      if (stopped) return;
      if (++misses > 3) stop(); else pump();
    });
  }
  function feed() {
    while (aus.length && frames.length + dec.decodeQueueSize < 6) {
      var au = aus.shift();
      dec.decode(new EncodedVideoChunk({ type: au.key ? 'key' : 'delta', timestamp: au.ts, data: au.data }));
    }
  }
  // Show the newest frame that is due on a wall clock anchored to the first frame;
  // re-anchor after a stall or a timestamp jump rather than racing to catch up.
  function tick() {
    tickTimer = null;
    if (stopped) return;
    if (!wanted() || !livePreviewsOn() || document.hidden || card.className === 'hidden') { stop(); return; }
    try { feed(); } catch (e) { stop(); return; }
    var now = Date.now();
    if (frames.length) {
      var clock = clockBase + (now - wallBase) * 1000;
      if (!anchored || frames[0].timestamp > clock + 2e6 || frames[0].timestamp < clock - 2e6) {
        anchored = true; clockBase = frames[0].timestamp; wallBase = now; clock = clockBase;
      }
      var pick = -1;
      for (var i = 0; i < frames.length && frames[i].timestamp <= clock; i++) pick = i;
      if (pick >= 0) {
        var f = frames[pick];
        drawPreviewSource(card, f, f.displayWidth, f.displayHeight);
        card._live = true;
        for (var j = 0; j <= pick; j++) frames[j].close();
        frames.splice(0, pick + 1);
      }
    } else if (!aus.length && !dec.decodeQueueSize) {
      anchored = false;                        // starved: start the clock again on the next frame
    }
    pump();
    tickTimer = setTimeout(tick, 1000 / LIVE_PREVIEW_FPS);
  }
  function begin() {
    if (stopped) return;
    dec = new VideoDecoder({
      output: function (frame) {
        if (stopped) { frame.close(); return; }
        frames.push(frame);
        if (frames.length > 12) frames.shift().close();
      },
      error: function () { stop(); }
    });
    try {
      dec.configure({ codec: variant.codec, hardwareAcceleration: 'prefer-software', optimizeForLatency: true });
    } catch (e) { stop(); return; }
    configuredAt = Date.now();
    if (main) main.addEventListener('pause', onMainPause);
    tick();
  }
  cancelSource = livePreviewSource(slug, function (master) {
    cancelSource = null;
    if (stopped) return;
    if (!master) { stop(); return; }
    fetchOk(master, 'text').then(function (txt) {
      if (stopped) return;
      variant = pickPreviewVariant(txt, master, livePreviewCardHeight());
      if (!variant) { stop(); return; }
      poll();
      begin();
    }, function () { stop(); });
  });
  return stop;
}
