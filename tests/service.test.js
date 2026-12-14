const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../services/com.barisahmet.kicktv.service/service.js'), 'utf8');

// unsupportedCurves: curve names this TV's TLS library does not know. Asking for a
// list that contains one throws, exactly as OpenSSL 1.0.2 does for X25519.
// keepsIdleConnections: an older Node, whose server.close() leaves a phone's
// kept-alive connection open and still answered.
function harness({ unsupportedCurves = [], tlsBroken = false, keepsIdleConnections = false, clock = Date } = {}) {
  const realHttp = require('node:http');
  const http = !keepsIdleConnections ? realHttp : { createServer(handler) {
    const server = realHttp.createServer(handler); server.closeIdleConnections = () => {}; return server;
  } };
  const handlers = {}, requests = [];
  const tls = {
    createSecureContext(options) {
      if (tlsBroken) throw Error('no TLS contexts here');
      for (const curve of String(options.ecdhCurve).split(':')) {
        if (unsupportedCurves.includes(curve)) throw Error('Failed to set ECDH curve');
      }
      return {};
    }
  };
  function Service() { this.register = (name, fn) => { handlers[name] = fn; }; }
  const https = {
    Agent: function (options) { this.options = options; },
    get(options, cb) {
      const req = new EventEmitter(); req.setTimeout = (ms, fn) => { req.timeout = fn; };
      req.abort = () => req.emit('error', Error('aborted'));
      requests.push({ options, cb, req }); return req;
    },
    request(options, cb) {
      const req = this.get(options, cb);
      req.end = body => { req.body = body; };
      return req;
    }
  };
  const timers = [];
  const context = { Date: clock, require: name => name === 'webos-service' ? Service : name === 'https' ? https : name === 'http' ? http : name === 'os' ? require('node:os') : name === 'tls' ? tls : assert.fail(name), Buffer, process,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; }, setInterval, clearInterval };
  vm.createContext(context); vm.runInContext(source, context);
  function begin(payload) {
    const replies = []; handlers.fetch({ payload, respond: value => replies.push(value) });
    return { replies, request: requests[requests.length - 1] };
  }
  function response(request, body, status = 200, headers = {}) {
    const res = new EventEmitter(); res.statusCode = status; res.headers = headers; res.setEncoding = value => { res.encoding = value; };
    request.cb(res); res.emit('data', body); return res;
  }
  function fetch(endpoint, value, compact = true, status = 200) {
    const { replies, request } = begin({ path: endpoint, compact });
    response(request, JSON.stringify(value), status).emit('end');
    return JSON.parse(replies[0].body);
  }
  return { ...context, handlers, begin, response, fetch, requests, timers };
}

test('chat descriptor uses the current per-channel endpoint and preserves TLS settings', () => {
  const h = harness(), replies = [];
  h.handlers.chatConnection({ payload: { channelId: 42 }, respond: r => replies.push(r) });
  const request = h.requests[0];
  assert.equal(request.options.host, 'web.kick.com');
  assert.equal(request.options.path, '/api/v1/realtime/channels/42/chat/connection');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.ecdhCurve, 'X25519:prime256v1:secp384r1');
  const body = JSON.parse(request.req.body);
  assert.equal(body.client.type, 'web');
  assert.deepEqual(body.capabilities.accepted_providers, [{ provider: 'pusher' }]);
  const descriptor = JSON.stringify({ data: { mode: 'websocket', connections: [
    { provider: 'pusher', credentials: { app_key: 'rotated-key', cluster: 'eu' } }
  ] } });
  h.response(request, descriptor).emit('end');
  assert.equal(replies[0].body, descriptor);
  assert.equal(replies[0].status, 200);
});

test('chat descriptor rejects invalid channel ids and settles failures once', () => {
  const h = harness();
  for (const channelId of [undefined, 0, -1, 1.5, '42/other', {}, Infinity]) {
    const replies = [];
    h.handlers.chatConnection({ payload: { channelId }, respond: r => replies.push(r) });
    assert.equal(replies[0].ok, false);
  }
  assert.equal(h.requests.length, 0);
  const replies = [];
  h.handlers.chatConnection({ payload: { channelId: 42 }, respond: r => replies.push(r) });
  const req = h.requests[0];
  h.timers[h.timers.length - 1].fn();
  h.response(req, '{}').emit('end');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].error, 'timeout');
});

const image = { src: 'https://images.test/large.webp', srcset: 'https://images.test/small.webp 480w', responsive: 'https://images.test/cat.webp 400w', url: 'https://images.test/fallback.webp' };
const category = { id: 3, slug: 'games', name: 'Games', banner: image, viewer_count: 21, viewers: 22, livestreams_count: 2, unused: 'omit' };
const livestream = { id: 8, slug: 'channel', is_live: true, viewer_count: 99, language: 'en', session_title: 'Test stream', created_at: '2026-09-12T10:00:00Z', thumbnail: image, categories: [category], channel: { id: 1, slug: 'channel', user: { id: 2, username: 'Channel', profile_pic: '/avatar', secret: 'unused' } }, unused: 'omit' };
const channel = { id: 1, slug: 'channel', playback_url: 'https://stream.test/live.m3u8?token=fake', followers_count: 90, followersCount: 90, isLive: true, is_live: true, user: { id: 2, username: 'Channel', profile_pic: '/avatar', unused: 'omit' }, livestream, chatroom: { id: 4, unused: 'omit' }, unused: 'omit' };
const vod = { id: 88, uuid: 'outer-id', source: 'https://stream.test/vod.m3u8?token=fake', duration: 7200000, created_at: '2026-09-12T10:00:00Z', session_title: 'Past stream', is_live: false, views: 18, thumbnail: image, categories: [category], video: { id: 89, uuid: 'stable-id', thumb: image, unused: 'omit' }, unused: 'omit' };
function at(value, key) { return key.split('.').reduce((v, k) => v == null ? undefined : v[k], value); }
function parity(raw, projected, paths) { for (const key of paths) assert.deepEqual(at(projected, key), at(raw, key), key); }

test('channel projection preserves normalization, chat, playback and preview fields', () => {
  const h = harness();
  for (const version of ['v1', 'v2']) {
    const projected = h.fetch('/api/' + version + '/channels/channel', channel);
    parity(channel, projected, ['slug', 'playback_url', 'user.username', 'user.profile_pic', 'livestream.is_live', 'livestream.viewer_count', 'livestream.session_title', 'livestream.created_at', 'livestream.thumbnail', 'livestream.categories.0.name', 'livestream.categories.0.slug', 'chatroom.id']);
    assert.equal(projected.unused, undefined); assert.equal(projected.user.unused, undefined);
  }
  const offline = h.fetch('/api/v2/channels/offline', { user: null, chatroom: null, livestream: null });
  assert.deepEqual(offline, { user: null, chatroom: null, livestream: null });
});

test('directory and category projections preserve wrappers and image descriptor shapes', () => {
  const h = harness();
  const result = h.fetch('/stream/livestreams/en?page=1', { data: [livestream], next_page_url: '/next', meta: { page: 1 } });
  parity(livestream, result.data[0], ['viewer_count', 'language', 'session_title', 'created_at', 'thumbnail', 'categories.0.name', 'categories.0.slug', 'channel.slug', 'channel.user.username']);
  assert.equal(result.next_page_url, '/next'); assert.deepEqual(result.meta, { page: 1 }); assert.equal(result.data[0].unused, undefined);
  const cats = h.fetch('/api/v1/subcategories?page=2', { data: [category], current_page: 2 });
  parity(category, cats.data[0], ['id', 'slug', 'name', 'banner', 'viewers', 'viewer_count', 'livestreams_count']);
  assert.equal(cats.current_page, 2);
  const stringImage = h.fetch('/stream/livestreams/en', { data: [{ thumbnail: '/image.jpg', categories: null, channel: null }] });
  assert.deepEqual(stringImage, { data: [{ thumbnail: '/image.jpg', categories: null, channel: null }] });
});

// Answers one request and returns the reply list of the Luna call it belongs to.
function answer(h, request, value, status = 200) {
  h.response(request, typeof value === 'string' ? value : JSON.stringify(value), status).emit('end');
}
test('VOD projection preserves playback validation, nested identity, progress matching and poster fallbacks', () => {
  for (const payload of [[vod], { data: [vod], next_cursor: 9 }]) {
    const h = harness();
    // Old list first; it names no channel id, so the channel is looked up. When
    // that fails the old list is passed on as it was, projected.
    const pending = h.begin({ path: '/api/v2/channels/channel/videos', compact: true });
    answer(h, pending.request, payload);
    assert.equal(h.requests[1].options.path, '/api/v2/channels/channel');
    answer(h, h.requests[1], { message: 'nope' }, 500);
    const result = JSON.parse(pending.replies[0].body);
    const projected = Array.isArray(result) ? result[0] : result.data[0];
    parity(vod, projected, ['id', 'uuid', 'source', 'duration', 'created_at', 'session_title', 'is_live', 'views', 'thumbnail', 'categories.0.name', 'categories.0.slug', 'video.id', 'video.uuid', 'video.thumb']);
    assert.equal(projected.unused, undefined); assert.equal(projected.video.unused, undefined);
    assert.equal(Array.isArray(result), Array.isArray(payload));
  }
});

// Kick's list since 2026-12-01 (web.kick.com, by channel id): no URL, new ids,
// duration in seconds, start time a few seconds before the old created_at.
const newVod = (id, start, extra = {}) => ({ id, start_time: start, duration: 3600, title: 'New ' + id, is_live: false, status: 'public',
  thumbnail: { src: 'https://web.kick.com/api/v1/videos/' + id + '/thumbnails/1.jpeg?cwt=x', srcSet: '' }, category: { id: 1, name: 'Chess', slug: 'chess' },
  viewer_count: 5, unused: 'omit', ...extra });
const oldVod = (n, created, extra = {}) => ({ id: n, channel_id: 77, created_at: created, source: '', duration: 3600000, session_title: 'Old ' + n,
  is_live: false, views: 100 + n, thumbnail: image, categories: [category], video: { id: 1000 + n, uuid: 'legacy-' + n, thumb: image }, ...extra });

test('past videos: the new list is served in the old shape, keeping old ids where the recording matches', () => {
  const h = harness();
  const pending = h.begin({ path: '/api/v2/channels/channel/videos', compact: true });
  answer(h, pending.request, [
    oldVod(1, '2026-11-30 21:42:59'),
    oldVod(2, '2026-11-01 10:00:00'),                                                       // pruned: not in the new list
    oldVod(3, '2026-10-01 10:00:00', { source: 'https://stream.test/old.m3u8' })          // still has a URL: kept
  ]);
  const latest = h.requests[1];
  assert.equal(latest.options.host, 'web.kick.com');
  assert.equal(latest.options.path, '/api/v1/channels/77/videos');
  assert.equal(latest.options.ecdhCurve, 'X25519:prime256v1:secp384r1');
  answer(h, latest, { data: [
    newVod('01aaaaaa-0000-7000-8000-000000000002', '2026-08-22T23:55:14Z'),                 // older, listed second
    newVod('01aaaaaa-0000-7000-8000-000000000001', '2026-11-30T21:42:54Z'),
    newVod('01aaaaaa-0000-7000-8000-000000000003', '2026-11-29T10:00:00Z', { status: 'subscribers' })
  ], message: 'Success' });
  const list = JSON.parse(pending.replies[0].body);
  assert.deepEqual(list.map(v => v.session_title), ['New 01aaaaaa-0000-7000-8000-000000000001', 'New 01aaaaaa-0000-7000-8000-000000000003', 'Old 3', 'New 01aaaaaa-0000-7000-8000-000000000002']);
  const [matched, gated, kept, unmatched] = list;
  // Matched: the old ids, start and views stay (progress is keyed by them); the rest is new.
  assert.equal(matched.vod_id, '01aaaaaa-0000-7000-8000-000000000001');
  assert.deepEqual(matched.video, { id: 1001, uuid: 'legacy-1', thumb: image });
  assert.equal(matched.id, 1); assert.equal(matched.created_at, '2026-11-30 21:42:59'); assert.equal(matched.views, 101);
  assert.equal(matched.duration, 3600000); assert.equal(matched.source, '');
  assert.deepEqual(matched.thumbnail, { src: 'https://web.kick.com/api/v1/videos/01aaaaaa-0000-7000-8000-000000000001/thumbnails/1.jpeg?cwt=x', srcset: '' });
  assert.deepEqual(matched.categories, [{ id: 1, name: 'Chess', slug: 'chess' }]);
  assert.equal(matched.unused, undefined);
  // Not public: listed, but nothing to play it with.
  assert.equal(gated.vod_id, undefined);
  // Only in the new list: its own id and start time.
  assert.equal(unmatched.id, '01aaaaaa-0000-7000-8000-000000000002'); assert.equal(unmatched.video, undefined);
  assert.equal(unmatched.created_at, '2026-08-22 23:55:14'); assert.equal(unmatched.vod_id, unmatched.id);
  assert.equal(kept.source, 'https://stream.test/old.m3u8'); assert.equal(kept.vod_id, undefined);

  // The channel id is remembered: next time both lists are asked for at once.
  const again = h.begin({ path: '/api/v2/channels/channel/videos', compact: true });
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[3].options.path, '/api/v1/channels/77/videos');
  answer(h, h.requests[3], { data: [newVod('01aaaaaa-0000-7000-8000-000000000001', '2026-11-30T21:42:54Z')] });
  assert.equal(again.replies.length, 0);
  answer(h, h.requests[2], [oldVod(1, '2026-11-30 21:42:59')]);
  assert.equal(JSON.parse(again.replies[0].body)[0].video.uuid, 'legacy-1');
});

test('past videos: an empty old list looks the channel up; a missing channel stays a 404', () => {
  const h = harness();
  const pending = h.begin({ path: '/api/v2/channels/fresh/videos', compact: true });
  answer(h, pending.request, []);
  assert.equal(h.requests[1].options.path, '/api/v2/channels/fresh');
  answer(h, h.requests[1], { ...channel, id: 501, slug: 'fresh' });
  assert.equal(h.requests[2].options.path, '/api/v1/channels/501/videos');
  answer(h, h.requests[2], { data: [newVod('01bbbbbb-0000-7000-8000-000000000001', '2026-12-01T09:00:00Z', { is_live: true, duration: 0 })] });
  const [live] = JSON.parse(pending.replies[0].body);
  assert.equal(live.is_live, true); assert.equal(live.duration, 0); assert.equal(live.vod_id, '01bbbbbb-0000-7000-8000-000000000001');

  const missing = h.begin({ path: '/api/v2/channels/gone/videos', compact: true });
  const before = h.requests.length;
  answer(h, missing.request, { message: 'Channel not found.' }, 404);
  assert.equal(h.requests.length, before);
  assert.equal(missing.replies[0].status, 404);

  const offline = h.begin({ path: '/api/v2/channels/down/videos', compact: true });
  offline.request.req.emit('error', Error('ECONNRESET'));
  answer(h, h.requests[h.requests.length - 1], { message: 'nope' }, 503);
  assert.equal(offline.replies[0].ok, false); assert.equal(offline.replies[0].error, 'ECONNRESET');
});

test('vodPlayback: asks Kick like its own player, then returns the playlist text with absolute URIs', () => {
  const h = harness(), replies = [];
  h.handlers.vodPlayback({ payload: { id: '01aaaaaa-0000-7000-8000-000000000001', slug: 'channel' }, respond: r => replies.push(r) });
  const post = h.requests[0];
  assert.equal(post.options.method, 'POST');
  assert.equal(post.options.host, 'web.kick.com');
  assert.equal(post.options.path, '/api/v1/stream/01aaaaaa-0000-7000-8000-000000000001/playback');
  assert.equal(post.options.ecdhCurve, 'X25519:prime256v1:secp384r1');
  const body = JSON.parse(post.req.body);
  assert.equal(body.video_player.player.player_name, 'web');
  assert.equal(body.video_session.url_path, 'channel/videos/01aaaaaa-0000-7000-8000-000000000001');
  assert.match(body.user_session.session_id, /^[0-9a-f-]{36}$/);
  const vodUrl = 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=abc';
  answer(h, post, { playback_url: { vod: vodUrl, live: 'https://live.test/x.m3u8' } });
  const get = h.requests[1];
  assert.equal(get.options.host, 'web.kick.com'); assert.equal(get.options.path, '/api/v1/stream/manifest.m3u8?init=abc');
  answer(h, get, '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="subs/en.m3u8",GROUP-ID="s"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://cdn.test/1080.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\n/abs/720.m3u8\n');
  assert.equal(replies[0].status, 200);
  const result = JSON.parse(replies[0].body);
  assert.equal(result.url, vodUrl);
  assert.equal(result.manifest, '#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,URI="https://web.kick.com/api/v1/stream/subs/en.m3u8",GROUP-ID="s"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://cdn.test/1080.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nhttps://web.kick.com/abs/720.m3u8\n');
});

test('vodPlayback: bad ids, Kick refusals and non-playlists all answer as failures', () => {
  const h = harness(), call = payload => { const r = []; h.handlers.vodPlayback({ payload, respond: v => r.push(v) }); return r; };
  for (const id of [undefined, 5, '../../x', 'short', 'a'.repeat(65)]) assert.equal(call({ id })[0].error, 'bad video id');
  assert.equal(h.requests.length, 0);
  const id = '01aaaaaa-0000-7000-8000-000000000001';
  const refused = call({ id, slug: 'bad slug/' });
  assert.equal(JSON.parse(h.requests[0].req.body).video_session.url_path, 'videos/' + id);
  answer(h, h.requests[0], { data: { type: 'Bad Request' } }, 400);
  assert.equal(refused[0].status, 400);
  const noUrl = call({ id }); answer(h, h.requests[1], { playback_url: { vod: '' } });
  assert.equal(noUrl[0].status, 404);
  const notPlaylist = call({ id }); answer(h, h.requests[2], { playback_url: { vod: 'https://web.kick.com/m.m3u8' } });
  answer(h, h.requests[3], '<html>challenge</html>');
  assert.equal(notPlaylist[0].status, 502);
  // A URL off Kick's domain is handed over for the player to load directly.
  const elsewhere = call({ id }); answer(h, h.requests[4], { playback_url: { vod: 'https://cdn.test/m.m3u8' } });
  assert.deepEqual(JSON.parse(elsewhere[0].body), { url: 'https://cdn.test/m.m3u8' });
  assert.equal(h.requests.length, 5);
});

test('search preserves channel suggestions and category search in the same response', () => {
  const h = harness();
  const result = h.fetch('/api/search?searched_word=ch', { channels: [channel], categories: [category], query: 'ch' });
  parity(channel, result.channels[0], ['slug', 'user.username', 'followers_count', 'followersCount', 'isLive', 'is_live']);
  parity(category, result.categories[0], ['slug', 'name', 'banner', 'viewers', 'viewer_count']);
  assert.equal(result.query, 'ch'); assert.equal(result.channels[0].unused, undefined);
});

test('compact is explicit, unrecognized endpoints are unchanged, and invalid JSON remains unchanged', () => {
  const h = harness(), body = '  ' + JSON.stringify(channel) + '\n';
  for (const compact of [undefined, false, 1, 'true']) {
    const pending = h.begin({ path: '/api/v2/channels/channel', compact }); h.response(pending.request, body).emit('end');
    assert.equal(pending.replies[0].body, body);
  }
  for (const endpoint of ['/api/v2/new-endpoint', '/api/v2/channels/channel/extra', '/api/v2/channels/channel/videos/extra']) {
    const pending = h.begin({ path: endpoint, compact: true }); h.response(pending.request, body).emit('end'); assert.equal(pending.replies[0].body, body);
  }
  const malformed = h.begin({ path: '/api/v2/channels/channel', compact: true }); h.response(malformed.request, '{broken').emit('end'); assert.equal(malformed.replies[0].body, '{broken');
  const rejected = h.begin({ path: '/api/v2/channels/channel', compact: true }); h.response(rejected.request, body, 403).emit('end'); assert.equal(rejected.replies[0].body, body);
});

test('network failure, truncation, and duplicate response events settle once', () => {
  const h = harness();
  const bad = h.begin({ path: '/other/path' }); assert.equal(bad.replies[0].error, 'bad path');
  const truncated = h.begin({ path: '/api/v2/channels/channel' });
  const res = h.response(truncated.request, '{}', 200, { 'content-length': '10' }); res.emit('end'); res.emit('aborted');
  assert.equal(truncated.replies.length, 1); assert.equal(truncated.replies[0].error, 'truncated response');
  const aborted = h.begin({ path: '/api/v2/channels/channel' });
  const res2 = h.response(aborted.request, '{}'); res2.emit('aborted'); res2.emit('end'); aborted.request.req.emit('error', Error('late'));
  assert.equal(aborted.replies.length, 1); assert.equal(aborted.replies[0].error, 'response aborted');
  const timeout = h.begin({ path: '/api/v2/channels/channel' }); timeout.request.req.timeout(); assert.equal(timeout.replies[0].error, 'aborted');
});

test('TLS fingerprint constants and connection reuse are unchanged', () => {
  const h = harness(); h.begin({ path: '/api/v2/channels/channel' });
  const options = h.requests[0].options;
  assert.equal(options.ecdhCurve, 'X25519:prime256v1:secp384r1');
  assert.equal(options.ciphers, ['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256', 'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384', 'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305', 'AES128-GCM-SHA256', 'AES256-GCM-SHA384'].join(':'));
  assert.equal(options.agent.options.keepAlive, true); assert.equal(options.agent.options.maxSockets, 6);
});

// Issue #1: OpenSSL 1.0.2 (webOS 5 and 6) has no X25519, and asking for it made
// every request throw before anything was sent.
test('a TV without X25519 falls back to the curves it has, for API and chat calls alike', () => {
  const h = harness({ unsupportedCurves: ['X25519'] });
  h.begin({ path: '/api/v2/channels/channel' });
  assert.equal(h.requests[0].options.ecdhCurve, 'prime256v1:secp384r1');
  h.handlers.chatConnection({ payload: { channelId: 42 }, respond() {} });
  assert.equal(h.requests[1].options.ecdhCurve, 'prime256v1:secp384r1');
});

test('a TV that only takes a single curve name still gets one it accepts', () => {
  const h = harness({ unsupportedCurves: ['X25519', 'secp384r1'] });
  h.begin({ path: '/api/v2/channels/channel' });
  assert.equal(h.requests[0].options.ecdhCurve, 'prime256v1');
});

test('when no curve list can be checked, requests leave the choice to the TV', () => {
  const h = harness({ tlsBroken: true });
  const pending = h.begin({ path: '/api/v2/channels/channel' });
  assert.equal('ecdhCurve' in h.requests[0].options, false);
  h.response(pending.request, '{}').emit('end');
  assert.equal(pending.replies[0].ok, true);
});

test('the health check reports which curves are in use', () => {
  for (const [options, curves] of [[{}, 'X25519:prime256v1:secp384r1'], [{ unsupportedCurves: ['X25519'] }, 'prime256v1:secp384r1'], [{ tlsBroken: true }, 'default']]) {
    const replies = [];
    harness(options).handlers.status({ respond: r => replies.push(r) });
    assert.equal(replies[0].curves, curves);
  }
});

// 7TV: the third-party emotes many Kick chats use. A big channel's set is over 2 MB
// of JSON, so the service boils it down to names and ids before it reaches the app.
const sevenTvEmote = (name, id, extra = {}) => ({ id, name, flags: 0, data: { id, name, animated: true, owner: { username: 'someone', connections: [] }, host: { url: '//cdn.7tv.app/emote/' + id, files: [{ name: '1x.webp' }] } }, ...extra });
function sevenTv(h, payload) {
  const replies = [], before = h.requests.length;
  h.handlers.sevenTv({ payload, respond: r => replies.push(r) });
  return { replies, request: h.requests.length > before ? h.requests[h.requests.length - 1] : null };
}

test('7TV: a channel set is fetched by Kick user id and reduced to names and ids', () => {
  const h = harness(), call = sevenTv(h, { userId: 676 });
  assert.equal(call.request.options.host, '7tv.io');
  assert.equal(call.request.options.path, '/v3/users/kick/676');
  assert.equal(call.request.options.method, undefined);
  h.response(call.request, JSON.stringify({ id: '676', platform: 'KICK', emote_set: { id: 'set', emotes: [
    sevenTvEmote('GAMBA', '01G3WEGZN0000ET2J0MQP5YJ0G'), sevenTvEmote('catJAM', '60ae7316f7c927fad14e6ca2')] } })).emit('end');
  assert.equal(call.replies[0].ok, true); assert.equal(call.replies[0].status, 200);
  assert.deepEqual(JSON.parse(call.replies[0].body), { emotes: [['GAMBA', '01G3WEGZN0000ET2J0MQP5YJ0G'], ['catJAM', '60ae7316f7c927fad14e6ca2']] });
});

test('7TV: the global set comes from its own endpoint', () => {
  const h = harness(), call = sevenTv(h, { global: true });
  assert.equal(call.request.options.path, '/v3/emote-sets/global');
  h.response(call.request, JSON.stringify({ id: 'global', emotes: [sevenTvEmote('Clap', '62fc0a0c4a75fd54bd3520a9')] })).emit('end');
  assert.deepEqual(JSON.parse(call.replies[0].body), { emotes: [['Clap', '62fc0a0c4a75fd54bd3520a9']] });
});

test('7TV: entries the app could not draw safely are left out', () => {
  const h = harness(), call = sevenTv(h, { userId: 1 });
  h.response(call.request, JSON.stringify({ emote_set: { emotes: [
    sevenTvEmote('ok', '01G3WEGZN0000ET2J0MQP5YJ0G'),
    sevenTvEmote('two words', '01G3WEGZN0000ET2J0MQP5YJ0H'),
    sevenTvEmote('badid', '../../evil'),
    sevenTvEmote('', '01G3WEGZN0000ET2J0MQP5YJ0J'),
    sevenTvEmote('x'.repeat(101), '01G3WEGZN0000ET2J0MQP5YJ0K'),
    null, 'text', { name: 'noid' }] } })).emit('end');
  assert.deepEqual(JSON.parse(call.replies[0].body), { emotes: [['ok', '01G3WEGZN0000ET2J0MQP5YJ0G']] });
});

test('7TV: a channel without 7TV, a bad id and a broken answer each say so', () => {
  const h = harness();
  const none = sevenTv(h, { userId: 5 });
  h.response(none.request, '{"status_code":404}', 404).emit('end');
  assert.equal(none.replies[0].status, 404);
  const noSet = sevenTv(h, { userId: 6 });
  h.response(noSet.request, JSON.stringify({ id: '6', emote_set: null })).emit('end');
  assert.deepEqual(JSON.parse(noSet.replies[0].body), { emotes: [] });
  for (const userId of [undefined, 0, -3, 1.5, '676', '1/../2', {}, Infinity]) {
    const bad = sevenTv(h, { userId });
    assert.equal(bad.request, null); assert.equal(bad.replies[0].ok, false);
  }
  const broken = sevenTv(h, { userId: 7 });
  h.response(broken.request, '<html>').emit('end');
  assert.equal(broken.replies[0].ok, false);
});

test('slow, oversized and unsendable requests still answer exactly once', () => {
  const h = harness();
  // an overall deadline, independent of the idle timeout
  const slow = h.begin({ path: '/api/v2/channels/channel' });
  const deadline = h.timers[h.timers.length - 1];
  assert.equal(deadline.ms, 11000);
  const res = h.response(slow.request, '{"a":');
  deadline.fn(); res.emit('data', '1}'); res.emit('end');
  assert.equal(slow.replies.length, 1); assert.equal(slow.replies[0].error, 'timeout');
  // a finished request clears its deadline
  const quick = h.begin({ path: '/api/v2/channels/channel' });
  const quickDeadline = h.timers[h.timers.length - 1];
  h.response(quick.request, '{}').emit('end');
  assert.equal(quickDeadline.cleared, true);
  // declared or streamed bodies past the cap are refused
  const declared = h.begin({ path: '/api/v2/channels/channel' });
  h.response(declared.request, '', 200, { 'content-length': String(9 * 1024 * 1024) });
  assert.equal(declared.replies.length, 1); assert.equal(declared.replies[0].error, 'too large');
  const streamed = h.begin({ path: '/api/v2/channels/channel' });
  const big = h.response(streamed.request, 'x'.repeat(5 * 1024 * 1024));
  big.emit('data', 'x'.repeat(5 * 1024 * 1024)); big.emit('end');
  assert.equal(streamed.replies.length, 1); assert.equal(streamed.replies[0].error, 'too large');
  // paths https.get would throw on are rejected up front
  for (const p of ['/api/v2/channels/a b', '/api/v2/channels/ç']) {
    const r = h.begin({ path: p }); assert.equal(r.replies[0].error, 'bad path');
  }
});

test('share server: page, backup download, restore inbox, token guard, stop', async () => {
  const h = harness();
  const call = (name, payload) => new Promise(resolve => h.handlers[name]({ payload, respond: resolve }));
  const token = 'abcdefghijkl1234';
  const started = await call('shareStart', { token, backup: '{"v":1}', names: ['<b>xqc</b>'] });
  assert.equal(started.ok, true);
  // Reached the way a phone reaches it, over the network address the TV would show.
  // (Loopback can belong to some other program listening on the same port.)
  const host = started.addresses[0] || '127.0.0.1';
  const base = 'http://' + host + ':' + started.port + '/' + token + '/';
  const page = await (await fetch(base)).text();
  assert.match(page, /&lt;b&gt;xqc&lt;\/b&gt;/, 'channel names are escaped');
  assert.equal(await (await fetch(base + 'backup.json')).text(), '{"v":1}');
  assert.equal((await fetch('http://' + host + ':' + started.port + '/wrongtoken12345/')).status, 404);
  const sent = await (await fetch(base + 'restore', { method: 'POST', body: JSON.stringify({ kind: 'names', data: ['a', 'b'] }) })).json();
  assert.equal(sent.ok, true);
  const bad = await fetch(base + 'restore', { method: 'POST', body: '{"kind":"evil"}' });
  assert.equal(bad.status, 400);
  const polled = await call('sharePoll', { token });
  assert.equal(JSON.stringify([polled.running, polled.visits, polled.inbox.kind, polled.inbox.data]), JSON.stringify([true, 1, 'names', ['a', 'b']]));
  assert.equal((await call('sharePoll', { token })).inbox, null, 'the inbox is handed over once');
  assert.equal((await call('sharePoll', { token: 'other' })).running, false);
  await call('shareStop', {});
  await assert.rejects(fetch(base));
});

// What a phone does with the page the TV serves: plain HTTP against the real
// server, with Kick answered by the harness.
async function phone(h, options = {}) {
  const call = (name, payload) => new Promise(resolve => h.handlers[name]({ payload, respond: resolve }));
  const token = 'abcdefghijkl1234';
  const started = await call('shareStart', Object.assign({ token, backup: '{"v":1}', names: [] }, options));
  const base = 'http://' + (started.addresses[0] || '127.0.0.1') + ':' + started.port + '/' + token + '/';
  // One connection per request: every test starts its own server on the same port,
  // and a connection kept from the previous one would reach a server that is gone.
  const send = (method, url, body) => new Promise((resolve, reject) => {
    const req = require('node:http').request(url, { method, agent: false }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text, get body() { return JSON.parse(text); } }));
    });
    req.on('error', reject); req.end(body);
  });
  const get = async file => { const r = await send('GET', base + file); return { status: r.status, body: r.body }; };
  const post = (file, value) => send('POST', base + file, JSON.stringify(value));
  // Waits for the service to ask Kick, then answers it.
  async function kickAnswers(count, body, status = 200) {
    for (let i = 0; i < 200 && h.requests.length < count; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(h.requests.length, count, 'the service asked Kick');
    const request = h.requests[count - 1];
    h.response(request, typeof body === 'string' ? body : JSON.stringify(body), status).emit('end');
    return request;
  }
  return { call, token, base, send, get, post, kickAnswers, stop: () => call('shareStop', {}) };
}

test('phone search asks Kick for the typed name and returns only what the page shows', async () => {
  const h = harness(), p = await phone(h);
  try {
    const pending = p.get('search?q=' + encodeURIComponent('xq c'));
    const request = await p.kickAnswers(1, { channels: [
      { id: 668, slug: 'xqc', playback_url: 'https://secret.example/master.m3u8', followersCount: 1651907, isLive: true,
        user: { id: 676, username: 'xQc', bio: 'long text', profilePic: 'https://files.kick.com/images/user/676/a.webp' }, verified: { id: 3496 } },
      { slug: 'quiet_one', followers_count: 12, is_live: false, user: { username: 'Quiet_One', profile_pic: 'https://files.kick.com/b.webp' }, verified: null },
      { slug: 'nopic', user: { username: 'NoPic', profilePic: 'javascript:alert(1)' } },
      { slug: 'Bad Slug', user: { username: 'never shown' } },
      null
    ], categories: [{ id: 1, name: 'Just Chatting' }] });
    assert.equal(request.options.host, 'kick.com');
    assert.equal(request.options.path, '/api/search?searched_word=xq%20c');
    assert.deepEqual(await pending, { status: 200, body: { ok: true, channels: [
      { slug: 'xqc', name: 'xQc', pic: 'https://files.kick.com/images/user/676/a.webp', live: true, followers: 1651907 },
      { slug: 'quiet_one', name: 'Quiet_One', pic: 'https://files.kick.com/b.webp', live: false, followers: 12 },
      { slug: 'nopic', name: 'NoPic', pic: '', live: false, followers: 0 }
    ] } });
  } finally { await p.stop(); }
});

test('phone search refuses queries it should not forward, without asking Kick', async () => {
  const h = harness(), p = await phone(h);
  try {
    for (const file of ['search', 'search?q=', 'search?q=a', 'search?q=%20%20a%20', 'search?q=' + 'x'.repeat(41), 'search?q=%E0%A4%A']) {
      const r = await p.get(file);
      assert.equal(r.status, 400, file); assert.equal(r.body.ok, false, file);
    }
    assert.equal(h.requests.length, 0);
    assert.equal((await p.send('GET', p.base.replace(p.token, 'wrongtoken12345') + 'search?q=xqc')).status, 404);
    assert.equal(h.requests.length, 0, 'a wrong token never reaches Kick');
  } finally { await p.stop(); }
});

test('phone search reports a Kick failure as a failure, not as an empty list', async () => {
  const h = harness(), p = await phone(h);
  try {
    const blocked = p.get('search?q=xqc');
    await p.kickAnswers(1, 'Just a moment...', 403);
    assert.deepEqual(await blocked, { status: 502, body: { ok: false, error: 'kick 403' } });
    const garbled = p.get('search?q=xqc');
    await p.kickAnswers(2, '<html>');
    const r = await garbled;
    assert.equal(r.status, 502); assert.equal(r.body.ok, false);
    const none = p.get('search?q=zzzz');
    await p.kickAnswers(3, { channels: [], categories: [] });
    assert.deepEqual(await none, { status: 200, body: { ok: true, channels: [] } });
  } finally { await p.stop(); }
});

test('phone search keeps at most four Kick searches in flight', async () => {
  const h = harness(), p = await phone(h);
  try {
    const waiting = [1, 2, 3, 4].map(n => p.get('search?q=name' + n));
    for (let i = 0; i < 200 && h.requests.length < 4; i++) await new Promise(r => setTimeout(r, 5));
    const fifth = await p.get('search?q=name5');
    assert.equal(fifth.status, 429);
    assert.equal(h.requests.length, 4, 'the fifth search never reached Kick');
    await p.kickAnswers(4, { channels: [] });
    const next = p.get('search?q=name6');
    await p.kickAnswers(5, { channels: [] });
    assert.equal((await next).status, 200, 'a finished search frees its place');
    for (const request of h.requests.slice(0, 3)) h.response(request, '{"channels":[]}').emit('end');
    await Promise.all(waiting);
  } finally { await p.stop(); }
});

test('phone state: what is on the TV, and whether the TV is still dealing with what was sent', async () => {
  const h = harness(), p = await phone(h, { names: ['xQc'], slugs: ['xqc', 'Not A Slug', 7] });
  try {
    assert.deepEqual((await p.get('state')).body, { ok: true, tv: 'idle', waiting: false, slugs: ['xqc'], names: ['xQc'] });
    await p.post('restore', { kind: 'names', data: ['adinross'] });
    assert.equal((await p.get('state')).body.waiting, true, 'sent, not yet picked up by the TV');
    // The TV is in the middle of an earlier import: it must not be handed more work.
    assert.equal((await p.call('sharePoll', { token: p.token, state: 'adding' })).inbox, null);
    let s = (await p.get('state')).body;
    assert.deepEqual([s.tv, s.waiting], ['adding', true]);
    // Free again: it takes the names, and from that moment it is asking.
    assert.equal(JSON.stringify((await p.call('sharePoll', { token: p.token, state: 'idle' })).inbox.data), '["adinross"]');
    s = (await p.get('state')).body;
    assert.deepEqual([s.tv, s.waiting], ['asking', false]);
    await p.call('sharePoll', { token: p.token, state: 'adding' });
    assert.equal((await p.get('state')).body.tv, 'adding');
    // The app sends its new list when it is done; the address stays the same.
    const again = await p.call('shareStart', { token: p.token, backup: '{"v":2}', names: ['xQc', 'AdinRoss'], slugs: ['xqc', 'adinross'] });
    assert.equal(p.base.indexOf(':' + again.port + '/') !== -1, true);
    await p.call('sharePoll', { token: p.token, state: 'idle' });
    assert.deepEqual((await p.get('state')).body, { ok: true, tv: 'idle', waiting: false, slugs: ['xqc', 'adinross'], names: ['xQc', 'AdinRoss'] });
    assert.equal((await p.send('GET', p.base + 'backup.json')).text, '{"v":2}', 'the download is the new list too');
    await p.call('sharePoll', { token: p.token, state: 'nonsense' });
    assert.equal((await p.get('state')).body.tv, 'idle', 'an unknown state is not passed on to the phone');
  } finally { await p.stop(); }
});

test('a phone that kept its connection open is not served after the popup closes', async () => {
  const h = harness({ keepsIdleConnections: true }), p = await phone(h);
  const http = require('node:http'), agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ask = file => new Promise(resolve => {
    const req = http.get(p.base + file, { agent }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve('closed'));
  });
  try {
    assert.equal(await ask('state'), 200);
    await p.stop();
    // Either the connection is gone or the request is turned away; never an answer.
    assert.notEqual(await ask('state'), 200);
    assert.notEqual(await ask('search?q=xqc'), 200);
    assert.equal(h.requests.length, 0, 'and nothing is asked of Kick');
  } finally { agent.destroy(); await p.stop(); }
});

/* The phone page's own script, run against a stand-in for the phone's browser: the
   elements the served page really has (by id), a fetch the test answers by hand,
   and timers the test fires. Asking for an id the page lacks returns null, as a
   browser would. */
async function phonePage(options) {
  const h = harness(), p = await phone(h, options);
  const html = (await p.send('GET', p.base)).text;
  const byId = {}, timers = [], calls = [];
  function element(tag) {
    let text = '';
    const el = { tagName: String(tag).toUpperCase(), children: [], className: '', hidden: false, value: '', style: {}, attrs: {},
      appendChild(child) { el.children.push(child); return child; },
      setAttribute(name, value) { el.attrs[name] = String(value); } };
    Object.defineProperty(el, 'textContent', {
      get: () => [text].concat(el.children.map(c => c.textContent)).join(' ').trim(),
      set: value => { text = String(value); el.children = []; } });
    return el;
  }
  for (const m of html.matchAll(/<(\w+)\s[^>]*\bid="([^"]+)"[^>]*>/g)) {
    byId[m[2]] = element(m[1]); byId[m[2]].hidden = /\shidden[\s>]/.test(m[0]);
  }
  const context = {
    document: { getElementById: id => byId[id] || null, createElement: element },
    fetch: (url, init) => new Promise((resolve, reject) => calls.push({ url, init,
      answer: (body, status = 200) => resolve({ status, ok: status < 400, json: async () => body }),
      fail: () => reject(Error('offline')) })),
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout: t => { const i = timers.indexOf(t); if (i !== -1) timers.splice(i, 1); }
  };
  vm.createContext(context);
  vm.runInContext(html.match(/<script>([\s\S]*)<\/script>/)[1], context);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const page = {
    el: id => byId[id], calls, timers, settle,
    last: () => calls[calls.length - 1],
    rows: () => byId.results.children,
    async tick() { timers.splice(0).forEach(t => t.fn()); await settle(); },
    async type(text) { byId.q.value = text; byId.q.oninput(); await page.tick(); },
    async answer(body, status) { page.last().answer(body, status); await settle(); },
    async press(target) { (typeof target === 'string' ? byId[target] : target).onclick(); await settle(); },
    stop: p.stop
  };
  return page;
}
const found = (...slugs) => ({ ok: true, channels: slugs.map(slug => (
  { slug, name: slug.toUpperCase(), pic: '', live: false, followers: 5 })) });
const tvSays = (tv, slugs, waiting = false) => ({ ok: true, tv, waiting, slugs, names: slugs.map(s => s.toUpperCase()) });

test('phone page: typing searches, a tap picks, and a channel the TV already has cannot be picked', async () => {
  const page = await phonePage({ slugs: ['xqc'], names: ['xQc'] });
  try {
    await page.type('x');
    assert.equal(page.calls.length, 0, 'one letter is not a search');
    await page.type(' xq ');
    assert.equal(page.last().url, 'search?q=xq');
    const answer = found('xqc', 'xqcfan');
    Object.assign(answer.channels[0], { followers: 1651907, live: true });
    answer.channels[1].followers = 1;
    await page.answer(answer);
    assert.equal(page.rows().length, 2);
    assert.match(page.rows()[0].textContent, /1\.7M followers.*LIVE/);
    assert.match(page.rows()[1].textContent, /XQCFAN.*\b1 follower\b(?!s)/);
    await page.press(page.rows()[0]);
    assert.equal(page.el('add').hidden, true, 'the TV already has this one');
    const picture = page.rows()[1].children[0];
    await page.press(page.rows()[1]);
    assert.equal(page.el('add').hidden, false);
    assert.match(page.el('add').textContent, /\b1\b/);
    assert.equal(page.rows()[1].children[0], picture, 'a tap redraws the row around the same picture, so it does not load again');
    await page.press(page.rows()[1]);
    assert.equal(page.el('add').hidden, true, 'a second tap takes the pick back');
  } finally { await page.stop(); }
});

test('phone page: picks are sent together and the page follows what the TV does with them', async () => {
  const page = await phonePage({ slugs: [], names: [] });
  try {
    await page.type('al'); await page.answer(found('alpha')); await page.press(page.rows()[0]);
    await page.type('be'); await page.answer(found('beta')); await page.press(page.rows()[0]);
    assert.match(page.el('add').textContent, /\b2\b/, 'a pick survives the next search');
    await page.press('add');
    assert.equal(page.last().url, 'restore'); assert.equal(page.last().init.method, 'POST');
    assert.deepEqual(JSON.parse(page.last().init.body), { kind: 'names', data: ['alpha', 'beta'] });
    await page.answer({ ok: true });
    assert.equal(page.el('add').hidden, true, 'nothing more to send until the picks change');
    await page.tick();
    assert.equal(page.last().url, 'state');
    await page.answer(tvSays('idle', [], true));          // the TV has not fetched it yet
    await page.tick(); await page.answer(tvSays('asking', []));
    const asking = page.el('msg').textContent;
    assert.notEqual(asking, '');
    await page.tick(); await page.answer(tvSays('adding', []));
    assert.notEqual(page.el('msg').textContent, asking, 'the page shows that the TV has started');
    await page.tick(); await page.answer(tvSays('idle', ['alpha']));
    assert.match(page.el('msg').textContent, /\b1\b/, 'how many went through');
    assert.match(page.el('msg').textContent, /BETA/, 'and which one did not');
    assert.equal(page.timers.length, 0, 'it stops asking the TV once it knows');
    assert.match(page.el('add').textContent, /\b1\b/, 'the one left over can be sent again');
    assert.match(page.el('count').textContent, /\b1\b/, 'the backup section counts the new channel');
    await page.type('al'); await page.answer(found('alpha')); await page.press(page.rows()[0]);
    assert.match(page.el('add').textContent, /\b1\b/, 'what was added now counts as on the TV');
  } finally { await page.stop(); }
});

test('phone page: an answer for something typed earlier is never shown', async () => {
  const page = await phonePage({ slugs: [] });
  try {
    await page.type('ab');
    await page.type('abc');
    assert.equal(page.calls.length, 1, 'one search at a time');
    await page.answer(found('old'));
    assert.equal(page.rows().length, 0);
    assert.equal(page.last().url, 'search?q=abc', 'the newest text is searched next');
    await page.answer(found('new'));
    assert.match(page.rows()[0].textContent, /NEW/);
  } finally { await page.stop(); }
});

test('phone page: a search that fails says so and the next one still works', async () => {
  const page = await phonePage({ slugs: [] });
  try {
    await page.type('xqc'); await page.answer({ ok: false, error: 'kick 403' }, 502);
    assert.equal(page.rows().length, 0);
    assert.notEqual(page.el('hint').textContent, '');
    await page.type('xqcc'); page.last().fail(); await page.settle();
    assert.notEqual(page.el('hint').textContent, '');
    await page.type('xq'); await page.answer(found('xqc'));
    assert.equal(page.rows().length, 1);
    assert.equal(page.el('hint').textContent, '');
  } finally { await page.stop(); }
});

test('phone page: a pasted list is cleaned up, and names the TV already has are left out', async () => {
  const page = await phonePage({ slugs: ['xqc'] });
  try {
    page.el('names').value = 'https://kick.com/Foo, xqc\n bar;b@d  FOO';
    await page.press('send');
    assert.deepEqual(JSON.parse(page.last().init.body), { kind: 'names', data: ['foo', 'bar'] });
    await page.answer({ ok: true });
    const sent = page.calls.length;
    page.el('names').value = 'xqc';
    await page.press('send');
    assert.equal(page.calls.length, sent, 'nothing new, nothing sent');
    assert.notEqual(page.el('msg').textContent, '');
  } finally { await page.stop(); }
});

test('phone page: when the TV cannot be reached, the picks stay ready to send again', async () => {
  const page = await phonePage({ slugs: [] });
  try {
    await page.type('al'); await page.answer(found('alpha')); await page.press(page.rows()[0]);
    await page.press('add');
    page.last().fail(); await page.settle();
    assert.notEqual(page.el('msg').textContent, '');
    assert.equal(page.el('add').hidden, false);
    assert.equal(page.timers.length, 0, 'nothing was sent, so there is nothing to wait for');
  } finally { await page.stop(); }
});

test('catalogue completeness requires both lists and preserves the current ID on an independent legacy failure', () => {
  const h = harness(), path = '/api/v2/channels/channel/videos';
  h.fetch('/api/v2/channels/channel', { ...channel, id: 77 });
  const item = newVod('01aaaaaa-0000-7000-8000-000000000001', '2026-11-30T21:42:54Z');
  const first = h.begin({ path, compact: true });
  assert.equal(h.requests.length, 3, 'validated channel metadata avoids a separate channel lookup');
  answer(h, h.requests[1], [oldVod(1, '2026-11-30 21:42:59')]);
  answer(h, h.requests[2], {}, 503);
  assert.equal(first.replies[0].catalogueComplete, false);
  const second = h.begin({ path });
  answer(h, h.requests[3], {}, 503);
  answer(h, h.requests[4], { data: [item] });
  assert.equal(second.replies[0].catalogueComplete, false);
  assert.equal(JSON.parse(second.replies[0].body)[0].vod_id, item.id);
  const recovered = h.begin({ path });
  answer(h, h.requests[5], [oldVod(1, '2026-11-30 21:42:59')]);
  answer(h, h.requests[6], { data: [item] });
  assert.equal(recovered.replies[0].catalogueComplete, true);
  assert.equal(JSON.parse(recovered.replies[0].body)[0].video.uuid, 'legacy-1');
});

test('all video catalogue steps and both playlist steps spend one eleven-second budget', () => {
  let now = 100000;
  const h = harness({ clock: { now: () => now, UTC: Date.UTC } });
  const job = h.begin({ path: '/api/v2/channels/fresh/videos', operationId: 'test-a' });
  now += 3800; answer(h, h.requests[0], []);
  assert.equal(h.timers.at(-1).ms, 7200);
  now += 4100; answer(h, h.requests[1], { id: 45, slug: 'fresh' });
  assert.equal(h.timers.at(-1).ms, 3100);
  h.timers.at(-1).fn();
  answer(h, h.requests[2], { data: [] });
  assert.equal(job.replies.length, 1);
  assert.equal(job.replies[0].catalogueComplete, false);
  const replies = [];
  h.handlers.vodPlayback({ payload: { id: 'fixture-vod', operationId: 'test-b' }, respond: r => replies.push(r) });
  now += 9500;
  answer(h, h.requests[3], { playback_url: { vod: 'https://web.kick.com/m.m3u8' } });
  assert.equal(h.timers.at(-1).ms, 1500);
  h.timers.at(-1).fn();
  answer(h, h.requests[4], '#EXTM3U');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].error, 'timeout');
});

test('cancelled catalogue does not start a subsequent lookup or answer twice', () => {
  const h = harness(), job = h.begin({ path: '/api/v2/channels/fresh/videos', operationId: 'test-c' });
  h.handlers.cancelOperation({ payload: { operationId: 'test-c' }, respond() {} });
  answer(h, job.request, [oldVod(1, '2026-11-30 21:42:59')]);
  assert.equal(job.replies.length, 1);
  assert.equal(job.replies[0].error, 'cancelled');
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers[0].cleared, true);
  assert.equal(Object.keys(h.activeOperations).length, 0);
});

test('malformed recording identities or times cannot establish catalogue completeness', () => {
  const modern = newVod('modern-id-9', '2026-11-30T21:42:54Z');
  const legacy = oldVod(9, '2026-11-30 21:42:59', { source: 'https://fixture.invalid/old.m3u8' });
  for (const bad of [{}, { created_at: legacy.created_at }, { id: 9 }, { id: 9, created_at: '2026-02-31 10:30:14' },
    { id: 9, video: { uuid: {} }, created_at: legacy.created_at }]) {
    const h = harness();
    h.fetch('/api/v2/channels/channel', { ...channel, id: 77 });
    const job = h.begin({ path: '/api/v2/channels/channel/videos' });
    answer(h, h.requests[1], [bad]);
    answer(h, h.requests[2], { data: [modern] });
    assert.equal(job.replies[0].catalogueComplete, false);
    assert.equal(JSON.parse(job.replies[0].body)[0].vod_id, modern.id);
  }
  for (const bad of [{ ...modern, start_time: '' }, { ...modern, start_time: 'not a time' },
    { ...modern, start_time: '2026-11-31T21:42:54Z' }, { ...modern, id: {} }, { ...modern, channel_id: 78 }]) {
    const h = harness(), job = h.begin({ path: '/api/v2/channels/channel/videos' });
    answer(h, h.requests[0], [legacy]);
    answer(h, h.requests[1], { data: [bad] });
    assert.equal(job.replies[0].catalogueComplete, false);
    assert.equal(JSON.parse(job.replies[0].body)[0].source, legacy.source);
  }
});

test('a channel lookup with a different slug cannot populate the channel cache or supply video IDs', () => {
  const h = harness(), path = '/api/v2/channels/channel/videos';
  const job = h.begin({ path });
  answer(h, h.requests[0], [vod]);
  answer(h, h.requests[1], { id: 77, slug: 'other-channel' });
  assert.equal(h.requests.length, 2);
  assert.equal(job.replies.length, 1);
  assert.equal(job.replies[0].catalogueComplete, false);
  assert.equal(JSON.parse(job.replies[0].body)[0].source, vod.source);
  assert.equal(h.channelIds.channel, undefined);
});

test('catalogue checks every legacy channel identity against the cached channel before merging', () => {
  const modern = newVod('modern-id-9', '2026-11-30T21:42:54Z');
  const missing = oldVod(1, '2026-11-28 18:05:00', { channel_id: undefined });
  const foreign = oldVod(9, '2026-11-30 21:42:59', {
    channel_id: undefined, channel: { id: 88 }, source: 'https://fixture.invalid/unrelated.m3u8'
  });
  for (const rows of [[foreign], [missing, foreign], [missing, { ...foreign, channel_id: 88, channel: undefined }]]) {
    const h = harness();
    h.fetch('/api/v2/channels/channel', { ...channel, id: 77 });
    const job = h.begin({ path: '/api/v2/channels/channel/videos', compact: true });
    answer(h, h.requests[2], { data: [modern] });
    answer(h, h.requests[1], rows);
    assert.equal(job.replies.length, 1);
    assert.equal(job.replies[0].catalogueComplete, false);
    const list = JSON.parse(job.replies[0].body);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, modern.id);
    assert.equal(list[0].video, undefined);
    assert.equal(list[0].source, '');
    assert.notEqual(h.channelIds.channel?.id, 88);
  }
});

test('catalogue checks every legacy channel identity after a cold lookup or list-derived ID', () => {
  const modern = newVod('modern-id-9', '2026-11-30T21:42:54Z');
  const matching = oldVod(3, '2026-11-28 18:05:00');
  const missing = { ...matching, channel_id: undefined };
  const foreign = oldVod(9, '2026-11-30 21:42:59', {
    channel_id: undefined, channel: { id: 88 }, source: 'https://fixture.invalid/unrelated.m3u8'
  });
  for (const rows of [[foreign], [missing, foreign], [matching, foreign], [missing, { ...foreign, channel_id: 88, channel: undefined }]]) {
    const h = harness(), job = h.begin({ path: '/api/v2/channels/channel/videos' });
    answer(h, job.request, rows);
    if (!rows[0].channel_id) {
      assert.equal(h.requests[1].options.path, '/api/v2/channels/channel');
      answer(h, h.requests[1], { id: 77, slug: 'channel' });
    }
    const latest = h.requests.at(-1);
    assert.equal(latest.options.path, '/api/v1/channels/77/videos');
    answer(h, latest, { data: [modern] });
    assert.equal(job.replies[0].catalogueComplete, false);
    const list = JSON.parse(job.replies[0].body);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, modern.id);
    assert.equal(list[0].video, undefined);
    assert.equal(list[0].source, '');
  }
});

test('catalogue checks every legacy channel identity even when the modern endpoint fails', () => {
  const h = harness();
  h.fetch('/api/v2/channels/channel', { ...channel, id: 77 });
  const job = h.begin({ path: '/api/v2/channels/channel/videos' });
  answer(h, h.requests[1], [
    oldVod(9, '2026-11-30 21:42:59', { channel_id: 88, source: 'https://fixture.invalid/unrelated.m3u8' }),
    oldVod(3, '2026-11-28 18:05:00', { channel_id: undefined, channel: { id: 77 }, source: 'https://fixture.invalid/own.m3u8' })
  ]);
  answer(h, h.requests[2], {}, 503);
  assert.equal(job.replies[0].catalogueComplete, false);
  assert.deepEqual(JSON.parse(job.replies[0].body).map(row => row.id), [3]);
  assert.equal(h.channelIds.channel, undefined);
});

test('failed channel lookup never mixes conflicting legacy channel IDs', () => {
  const h = harness(), job = h.begin({ path: '/api/v2/channels/channel/videos' });
  answer(h, job.request, [
    oldVod(1, '2026-11-28 18:05:00', { channel_id: undefined }),
    oldVod(2, '2026-11-28 18:06:00', { source: 'https://fixture.invalid/a.m3u8' }),
    oldVod(3, '2026-11-28 18:07:00', { source: 'https://fixture.invalid/b.m3u8', channel_id: undefined, channel: { id: 88 } })
  ]);
  answer(h, h.requests[1], {}, 503);
  assert.equal(job.replies[0].catalogueComplete, false);
  assert.deepEqual(JSON.parse(job.replies[0].body), []);
});

test('phone submissions during import preserve the first request and allow retry after pickup', () => {
  const h = harness(), token = '1234567890abcdef';
  Object.assign(h.share, { server: {}, token });
  function post(payload) {
    const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/' + token + '/restore' });
    const res = { writeHead(code) { this.status = code; }, end(data) { this.body = JSON.parse(data); } };
    h.shareHandler(req, res);
    req.emit('data', Buffer.from(JSON.stringify(payload)));
    req.emit('end');
    return res;
  }
  function poll(state) {
    let result;
    h.handlers.sharePoll({ payload: { token, state }, respond(reply) { result = reply; } });
    return result.inbox;
  }
  const first = { kind: 'names', data: ['first'] }, second = { kind: 'backup', data: { v: 1 } };
  poll('adding');
  assert.equal(post(first).body.ok, true);
  assert.equal(poll('adding'), null);
  const busy = post(second);
  assert.equal(busy.status, 409);
  assert.equal(busy.body.ok, false);
  assert.match(busy.body.error, /try again/i);
  assert.deepEqual(Array.from(poll('idle').data), first.data);
  assert.equal(poll('idle'), null);
  assert.equal(post(second).body.ok, true);
  assert.equal(poll('idle').data.v, 1);
});
