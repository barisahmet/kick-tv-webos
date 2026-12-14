const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const response = (etag, blob = {}) => ({ ok: true, status: 200, headers: { get: k => (k === 'etag' ? etag : null) }, blob: () => Promise.resolve(blob) });
function fixture(bitmap) {
  let now = 0, id = 0;
  const timers = new Map(), images = [], requests = [];
  const h = { console, logError() {}, pickSrcsetUrl() { return null; }, setInterval() {}, document: { getElementById: () => ({ addEventListener() {} }) },
    setTimeout(fn, ms) { timers.set(++id, { fn, at: now + ms }); return id; }, clearTimeout(i) { timers.delete(i); },
    Image: function () { images.push(this); },
    AbortController: function () { this.signal = {}; this.abort = () => { this.aborted = true; }; },
    fetch(url, opts) { return new Promise((resolve, reject) => requests.push({ url, opts, resolve, reject })); }
  };
  h.window = { addEventListener() {}, createImageBitmap: bitmap, fetch: h.fetch, AbortController: h.AbortController };
  h.createImageBitmap = bitmap;
  vm.createContext(h); vm.runInContext(fs.readFileSync('app/js/sidebar.js', 'utf8'), h);
  h.previewTargetSize = () => ({ w: 20, h: 10 });
  return { h, images, requests, advance(ms) {
    const until = now + ms;
    for (;;) {
      const due = [...timers].filter(([,t]) => t.at <= until).sort((a,b) => a[1].at-b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]); now = due[1].at; due[1].fn();
    }
    now = until;
  } };
}
test('a hung image fallback settles and releases the channel for another preview request', () => {
  const f = fixture(); let completed = 0;
  f.h.serviceGet = (path, cb) => cb(null, { livestream: { thumbnail: { url: 'frame' } } });
  f.h.fetchPreviewUrl('alpha', () => completed++);
  const late = f.images[0].onload;
  f.advance(3000);
  assert.equal(completed, 1);
  assert.equal(f.h.previewPending.alpha, undefined);
  late(); assert.equal(completed, 1);
  assert(!f.h.previewCache.alpha || !f.h.previewCache.alpha.ready);
  f.h.fetchPreviewUrl('alpha', () => completed++);
  f.images[1].onload();
  assert.equal(completed, 2);
  assert.equal(f.h.previewCache.alpha.ready, true);
});
test('a stuck decoder cannot block the next frame and late bitmaps are released', async () => {
  let resolve; const f = fixture(() => new Promise(r => { resolve = r; }));
  let first = 0, second = 0, closed = 0;
  f.h.loadPreviewFrame('one', null, () => first++);
  f.requests[0].resolve(response(null)); await flush();
  f.advance(3000);
  assert.equal(first, 1);
  resolve({ close() { closed++; } }); await Promise.resolve();
  assert.equal(closed, 1);
  f.h.createImageBitmap = () => Promise.resolve({ width: 20, height: 10 });
  f.h.scalePreviewBitmap = x => x;
  f.h.loadPreviewFrame('two', null, bitmap => { if (bitmap) second++; });
  f.requests[1].resolve(response(null)); await flush();
  f.advance(50); // preparation queue yields between frames
  await flush();
  assert.equal(second, 1);
  assert.equal(first, 1);
});

test('the three-second preview budget includes metadata lookup and ignores its late response', () => {
  const f = fixture(); let reply, completed = 0, cancelled = 0;
  f.h.serviceGet = (path, cb) => { reply = cb; return { cancel() { cancelled++; } }; };
  f.h.fetchPreviewUrl('alpha', () => completed++);
  f.advance(3000);
  assert.equal(completed, 1);
  assert.equal(cancelled, 1);
  reply(null, { livestream: { thumbnail: { url: 'late' } } });
  assert.equal(f.images.length, 0);
  assert.equal(f.h.previewPending.alpha, undefined);
});
test('a slow metadata reply leaves only the remaining budget for the image', () => {
  const f = fixture(); let reply, completed = 0;
  f.h.serviceGet = (path, cb) => { reply = cb; };
  f.h.previewCache.alpha = { ready: true, url: 'previous', t: 0 };
  f.h.fetchPreviewUrl('alpha', () => completed++);
  f.advance(2500);
  reply(null, { livestream: { thumbnail: { url: 'new' } } });
  const late = f.images[0].onload;
  f.advance(500);
  assert.equal(completed, 1);
  assert.equal(f.h.previewCache.alpha.url, 'previous');
  late();
  assert.equal(completed, 1);
  assert.equal(f.h.previewCache.alpha.url, 'previous');
});

// Kick serves every frame of a channel from one address (max-age=60 with
// stale-while-revalidate), so a frame request must revalidate, not trust the cache.
test('frames are revalidated, and an unchanged ETag is reported without a decode', async () => {
  let decoded = 0; const f = fixture(() => { decoded++; return Promise.resolve({ width: 20, height: 10 }); });
  f.h.scalePreviewBitmap = x => x;
  const got = [];
  f.h.loadPreviewFrame('frame', '"e1"', (bitmap, img, etag) => got.push({ bitmap, img, etag }));
  assert.equal(f.requests[0].opts.cache, 'no-cache');
  f.requests[0].resolve(response('"e1"')); await flush();
  assert.deepEqual(got, [{ bitmap: null, img: null, etag: '"e1"' }]);
  assert.equal(decoded, 0);
  f.h.loadPreviewFrame('frame', '"e1"', (bitmap, img, etag) => got.push({ bitmap, img, etag }));
  f.requests[1].resolve(response('"e2"')); await flush(); f.advance(50); await flush();
  assert.equal(decoded, 1);
  assert.equal(got[1].etag, '"e2"');
  assert(got[1].bitmap);
});
test('a failed frame request falls back to an image element', async () => {
  const f = fixture(() => Promise.resolve({ width: 20, height: 10 }));
  let result;
  f.h.loadPreviewFrame('frame', null, (bitmap, img) => { result = img; });
  f.requests[0].resolve({ ok: false, status: 503, headers: { get: () => null } }); await flush();
  assert.equal(f.images.length, 1);
  f.images[0].onload();
  assert.equal(result, f.images[0]);
});
test('a slow frame request is aborted after 1.5s and retried as an image', async () => {
  const f = fixture(() => Promise.resolve({ width: 20, height: 10 }));
  f.h.loadPreviewFrame('frame', null, () => {});
  f.advance(1500);
  assert.equal(f.images.length, 1);
  f.requests[0].reject(new Error('aborted')); await flush();
  assert.equal(f.images.length, 1, 'the abort does not start a second fallback');
});
test('withdrawing the only waiter drops the lookup; a shared one keeps going', () => {
  const f = fixture(); let cancelled = 0, a = 0, b = 0, reply;
  f.h.serviceGet = (path, cb) => { reply = cb; return { cancel() { cancelled++; } }; };
  const stopA = f.h.fetchPreviewUrl('alpha', () => a++, true);
  const stopB = f.h.fetchPreviewUrl('alpha', () => b++, true);
  stopA();
  assert.equal(cancelled, 0);
  assert(f.h.previewPending.alpha);
  stopB();
  assert.equal(cancelled, 1);
  assert.equal(f.h.previewPending.alpha, undefined);
  reply(null, { livestream: { thumbnail: { url: 'late' } } });
  assert.equal(a + b, 0);
  assert.equal(f.requests.length + f.images.length, 0, 'no frame is fetched for a withdrawn lookup');
  stopB();
  const stopC = f.h.fetchPreviewUrl('alpha', () => {}, true);
  assert(f.h.previewPending.alpha, 'a late withdrawal cannot touch the next lookup');
  stopC();
});

// The background warmer. Lookups run one at a time behind everything else, so
// starting every channel's three-second budget at once left the later ones no time.
function warmFixture() {
  const f = fixture(), asked = [], replies = [];
  const slugs = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  f.h.state = { ready: true, order: slugs, tempChannel: null, sidebarOpen: false, sideItems: [], sideFocus: 0,
    channels: Object.fromEntries(slugs.map(s => [s, { live: true }])) };
  f.h.saver = { on: false };
  f.h.serviceGet = (path, cb) => { asked.push(path.split('/').pop()); replies.push(cb); return { cancel() {} }; };
  return { f, asked, replies, slugs };
}
test('warming gives every live channel its own three seconds, one after another', () => {
  const { f, asked, replies, slugs } = warmFixture();
  f.h.warmPreviews(true);
  assert.deepEqual(asked, ['a'], 'one lookup at a time');
  // 0.7s a lookup: eight of them take 5.6s, far past any one channel's budget.
  for (let i = 0; i < 8; i++) { f.advance(700); replies[i](null, { livestream: { thumbnail: null } }); }
  assert.deepEqual(asked, slugs, 'and the last channel is still reached');
});
test('a lookup that never answers gives up after its three seconds and the next channel gets its turn', () => {
  const { f, asked } = warmFixture();
  f.h.warmPreviews(true);
  f.advance(2999);
  assert.deepEqual(asked, ['a']);
  f.advance(1);
  assert.deepEqual(asked, ['a', 'b']);
});
test('a second warm pass while one is under way does not double up', () => {
  const { f, asked, replies } = warmFixture();
  f.h.warmPreviews(true);
  f.h.warmPreviews(true);
  assert.deepEqual(asked, ['a']);
  replies[0](null, { livestream: { thumbnail: null } });
  assert.deepEqual(asked, ['a', 'b']);
});
