const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const SOURCE = fs.readFileSync('app/js/live-preview.js', 'utf8');

// ---- a tiny MPEG-TS writer, enough for PAT + PMT + one H.264 stream ----
function packet(pid, pusi, payload) {
  const b = new Uint8Array(188).fill(0xff);
  b[0] = 0x47; b[1] = (pusi ? 0x40 : 0) | (pid >> 8); b[2] = pid & 0xff;
  if (payload.length >= 184) { b[3] = 0x10; b.set(payload.subarray(0, 184), 4); return b; }
  const afl = 183 - payload.length;
  b[3] = 0x30; b[4] = afl;
  if (afl > 0) b[5] = 0;
  b.set(payload, 5 + afl);
  return b;
}
function pes(pts, es) {
  const h = [0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5,
    0x21 | ((pts / 2 ** 29) & 0x0e), (pts >> 22) & 0xff, 0x01 | ((pts >> 14) & 0xfe), (pts >> 7) & 0xff, 0x01 | ((pts << 1) & 0xfe)];
  const out = new Uint8Array(h.length + es.length); out.set(h); out.set(es, h.length); return out;
}
function segment(units) {   // units: [{ pts, nal, size }]
  const pkts = [
    packet(0, true, Uint8Array.from([0, 0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 1, 2, 3, 4])),
    packet(0x1000, true, Uint8Array.from([0, 0x02, 0xb0, 18, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0x00, 0x1b, 0xe1, 0x00, 0xf0, 0x00, 1, 2, 3, 4]))
  ];
  for (const u of units) {
    const es = new Uint8Array(u.size || 40);
    let o = 0;
    if (u.nal === 5) { es.set([0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3], 0); o = 13; }
    es.set([0, 0, 0, 1, u.nal === 5 ? 0x65 : 0x41], o);
    const p = pes(u.pts, es);
    for (let i = 0; i < p.length; i += 184) pkts.push(packet(0x100, i === 0, p.subarray(i, i + 184)));
  }
  const out = new Uint8Array(pkts.length * 188);
  pkts.forEach((p, i) => out.set(p, i * 188));
  return out;
}

function load(extra = {}) {
  const h = { console, URL, Uint8Array, Math, Date, Promise, Error, Object, JSON, ...extra };
  h.window = h;
  vm.createContext(h);
  vm.runInContext(SOURCE, h);
  return h;
}

test('the rendition is the smallest that covers the card on screen', () => {
  const h = load({ fetch() {}, VideoDecoder: undefined });
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=8967000,RESOLUTION=1920x1080,CODECS="avc1.64002A,mp4a.40.2"',
    '1080p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=1427999,RESOLUTION=852x480,CODECS="avc1.4D401F,mp4a.40.2"',
    '480p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=160000,CODECS="mp4a.40.2"',
    'audio_only/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2"',
    'https://cdn.example/160p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=630000,RESOLUTION=640x360,CODECS="avc1.4D401E,mp4a.40.2"',
    '360p/index.m3u8'
  ].join('\n');
  const base = 'https://edge.example/master.m3u8?token=x';
  const v = h.pickPreviewVariant(master, base, 240);
  assert.equal(v.url, 'https://edge.example/360p/index.m3u8');
  assert.equal(v.codec, 'avc1.4D401E');
  assert.equal(v.height, 360);
  assert.equal(h.pickPreviewVariant(master, base, 160).height, 160, 'an exact fit is enough');
  assert.equal(h.pickPreviewVariant(master, base, 2000).height, 1080, 'nothing covers it: the tallest');
  assert.equal(h.pickPreviewVariant('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="mp4a.40.2"\na.m3u8', 'https://x/', 240), null);
});
test('the card height is read in page pixels, not device pixels', () => {
  const h = load({ fetch() {}, VideoDecoder: undefined, devicePixelRatio: 2, previewTargetSize: () => ({ w: 852, h: 480, r: 20 }) });
  assert.equal(h.livePreviewCardHeight(), 240);
});
test('a media playlist gives numbered absolute segments', () => {
  const h = load({ fetch() {}, VideoDecoder: undefined });
  const pl = h.parseMediaPlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:144\n#EXTINF:4.1,live\nseg/a.ts\n#EXTINF:4.1,live\nhttps://cdn/b.ts\n', 'https://edge/v/index.m3u8');
  assert.equal(pl.target, 6);
  assert.equal(pl.ended, false);
  assert.deepEqual(JSON.parse(JSON.stringify(pl.segs)), [{ seq: 144, url: 'https://edge/v/seg/a.ts' }, { seq: 145, url: 'https://cdn/b.ts' }]);
  assert.equal(h.parseMediaPlaylist('#EXT-X-ENDLIST', 'https://x/').ended, true);
});
test('MPEG-TS demux yields H.264 access units with timestamps and keyframes', () => {
  const h = load({ fetch() {}, VideoDecoder: undefined });
  const aus = h.demuxTsVideo(segment([{ pts: 900000, nal: 5, size: 400 }, { pts: 903000, nal: 1, size: 60 }]));
  assert.equal(aus.length, 2);
  assert.equal(aus[0].key, true);
  assert.equal(aus[1].key, false);
  assert.equal(aus[0].ts, 10000000);
  assert.equal(aus[1].ts, Math.round(903000 * 100 / 9));
  assert.equal(aus[0].data.length, 400, 'a PES spread over several packets is joined');
  assert.deepEqual(Array.from(aus[0].data.subarray(0, 5)), [0, 0, 0, 1, 0x67]);
});
test('the option is hidden without a software H.264 decoder', async () => {
  assert.equal(load({ fetch() {}, VideoDecoder: undefined }).livePreviewSupport, false);
  const decoder = isConfigSupported => Object.assign(function () {}, { isConfigSupported });
  const no = load({ fetch() {}, EncodedVideoChunk() {}, VideoDecoder: decoder(() => Promise.resolve({ supported: false })) });
  const yes = load({ fetch() {}, EncodedVideoChunk() {}, VideoDecoder: decoder(c => Promise.resolve({ supported: c.hardwareAcceleration === 'prefer-software' })) });
  assert.equal(no.livePreviewSupport, null, 'unknown until the browser answers');
  await new Promise(r => setImmediate(r));
  assert.equal(no.livePreviewSupport, false);
  assert.equal(yes.livePreviewSupport, true);
});

// ---- a whole preview session against fakes ----
function session(opts = {}) {
  let now = 1000, id = 0;
  const timers = new Map(), fetched = [], decoders = [], drawn = [], aborted = [];
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=230000,RESOLUTION=284x160,CODECS="avc1.4D401F,mp4a.40.2"\nhttps://cdn/160p.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=630000,RESOLUTION=640x360,CODECS="avc1.4D401F,mp4a.40.2"\nhttps://cdn/360p.m3u8\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1427999,RESOLUTION=852x480,CODECS="avc1.4D401F,mp4a.40.2"\nhttps://cdn/480p.m3u8\n';
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:4,\nhttps://cdn/s10.ts\n#EXTINF:4,\nhttps://cdn/s11.ts\n#EXTINF:4,\nhttps://cdn/s12.ts\n';
  const seg = n => segment(Array.from({ length: 8 }, (_, i) => ({ pts: 90000 * 4 * n + i * 3000, nal: i === 0 ? 5 : 1 })));
  const main = { paused: false, listeners: {}, addEventListener(n, f) { this.listeners[n] = f; }, removeEventListener(n) { delete this.listeners[n]; } };
  const h = load({
    Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(++id, { fn, at: now + (ms || 0) }); return id; },
    clearTimeout(i) { timers.delete(i); },
    AbortController: function () { this.signal = {}; this.abort = () => aborted.push(1); },
    fetch(url) {
      fetched.push(url);
      const body = url.includes('master') ? master : url.endsWith('.m3u8') ? playlist : seg(parseInt(/s(\d+)/.exec(url)[1], 10));
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(body), arrayBuffer: () => Promise.resolve(body.buffer) });
    },
    EncodedVideoChunk: function (init) { Object.assign(this, init); },
    VideoDecoder: Object.assign(function (init) {
      this.state = 'unconfigured'; this.decodeQueueSize = 0; this.chunks = []; decoders.push(this);
      this.configure = cfg => { this.config = cfg; this.state = 'configured'; };
      this.decode = chunk => { this.chunks.push(chunk); Promise.resolve().then(() => init.output({ timestamp: chunk.timestamp, displayWidth: 284, displayHeight: 160, close() { this.closed = true; } })); };
      this.close = () => { this.state = 'closed'; };
    }, { isConfigSupported: () => Promise.resolve({ supported: true }) }),
    document: { hidden: false, getElementById: () => main },
    drawPreviewSource(card, frame) { drawn.push(frame); },
    devicePixelRatio: 2,
    previewTargetSize: () => ({ w: 852, h: 480, r: 20 }),
    playbackUrlFresh: () => true,
    serviceGet: opts.serviceGet || (() => { throw new Error('lookup not expected'); })
  });
  h.livePreviewSupport = true;
  h.settings = { livePreviews: true };
  h.state = { current: 'playing', vod: null, channels: { alpha: { live: true } } };
  h.previewPlaybackUrls = opts.noUrl ? {} : { alpha: 'https://edge/master.m3u8?token=t' };
  const card = { className: '' };
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  async function advance(ms) {
    const until = now + ms;
    for (;;) {
      await flush();
      const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn();
    }
    now = until; await flush();
  }
  return { h, card, main, fetched, decoders, drawn, aborted, advance, flush, segs: () => fetched.filter(u => u.endsWith('.ts')) };
}
test('a preview starts at once, on the rendition that covers the card', async () => {
  const s = session(); let wanted = true;
  s.h.startLivePreview('alpha', s.card, () => wanted);
  await s.advance(1);
  assert.deepEqual(s.fetched.slice(0, 2), ['https://edge/master.m3u8?token=t', 'https://cdn/360p.m3u8']);
  assert.equal(s.decoders[0].config.hardwareAcceleration, 'prefer-software');
  assert.equal(s.decoders[0].config.codec, 'avc1.4D401F');
  assert.equal(s.segs()[0], 'https://cdn/s11.ts', 'starts one segment behind the live edge, with no wait');
  await s.advance(300);
  assert(s.drawn.length > 0, 'frames reach the card');
  assert.equal(s.decoders[0].chunks[0].type, 'key');
  assert(s.drawn.every(f => f.closed), 'every drawn frame is released');
  assert.equal(s.card._live, true);
});
test('moving away stops fetching, closes the decoder and hands the canvas back', async () => {
  const s = session(); let wanted = true;
  s.h.startLivePreview('alpha', s.card, () => wanted);
  await s.advance(300);
  assert(s.drawn.length > 0);
  wanted = false;
  await s.advance(100);
  const count = s.fetched.length;
  await s.advance(10000);
  assert.equal(s.fetched.length, count, 'nothing is fetched after stopping');
  assert.equal(s.decoders[0].state, 'closed');
  assert(s.aborted.length > 0, 'requests in flight are aborted');
  assert.equal(s.card._live, false);
  assert.equal(s.card._frame, null, 'the still is redrawn next time');
});
test('turning the setting off stops a running preview', async () => {
  const s = session();
  s.h.startLivePreview('alpha', s.card, () => true);
  await s.advance(300);
  s.h.settings.livePreviews = false;
  await s.advance(200);
  assert.equal(s.decoders[0].state, 'closed');
});
test('stopping before the playback link arrives cancels the lookup', async () => {
  let cancelled = 0, reply;
  const s = session({ noUrl: true, serviceGet: (path, cb) => { reply = cb; return { cancel() { cancelled++; } }; } });
  const stop = s.h.startLivePreview('alpha', s.card, () => true);
  stop();
  assert.equal(cancelled, 1);
  reply(null, { livestream: { is_live: true }, playback_url: 'https://edge/master.m3u8?token=t' });
  await s.advance(2000);
  assert.equal(s.fetched.length, 0);
});
test('a main stream that pauses as the preview starts turns live previews off for the session', async () => {
  const s = session();
  s.h.startLivePreview('alpha', s.card, () => true);
  await s.advance(100);
  s.main.paused = true; s.main.listeners.pause();
  await s.advance(300);
  assert.equal(s.h.livePreviewSessionOff, true);
  assert.equal(s.decoders[0].state, 'closed');
  assert.equal(s.h.livePreviewsOn(), false);
});
test('a channel switch (which also pauses the main video) does not count', async () => {
  const s = session();
  s.h.startLivePreview('alpha', s.card, () => true);
  await s.advance(100);
  s.main.paused = true; s.main.listeners.pause();
  s.h.state.current = 'alpha';
  await s.advance(300);
  assert.equal(s.h.livePreviewSessionOff, false);
});
