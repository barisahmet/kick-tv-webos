/* Past videos from Kick's list since 2026-12-01: records carry a vod_id instead of
   a URL, and every start or reconnect asks the service for a fresh playlist.
   Synthetic fixtures only; the service and hls.js are stubbed. */
window.runVodplaybackTests = async function (assert) {
  var real = { serviceGet: serviceGet, serviceRequest: serviceRequest, Hls: window.Hls };
  var lists = [], playlists = [], players = [];
  function FakeHls(config) {
    this.config = config; this.handlers = {}; this.source = null; this.destroyed = false; this.levels = [];
    players.push(this);
  }
  FakeHls.isSupported = function () { return true; };
  FakeHls.Events = { ERROR: 'e', MANIFEST_PARSED: 'mp', LEVEL_SWITCHED: 'ls', FRAG_LOADED: 'fl', LEVEL_LOADED: 'll' };
  FakeHls.ErrorTypes = { MEDIA_ERROR: 'media' };
  FakeHls.prototype.on = function (name, fn) { this.handlers[name] = fn; };
  FakeHls.prototype.loadSource = function (src) { this.source = src; };
  FakeHls.prototype.attachMedia = function () {};
  FakeHls.prototype.destroy = function () { this.destroyed = true; };
  FakeHls.prototype.recoverMediaError = function () {};
  var ID = '01a22e69-2b30-77b4-bd96-cf08a2bb583a';
  var MANIFEST = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\nhttps://cdn.test/1080.m3u8\n';
  try {
    window.Hls = FakeHls;
    serviceGet = function (path, cb, opts) { lists.push({ path: path, cb: cb, opts: opts }); return function () {}; };
    serviceRequest = function (method, payload, cb) { playlists.push({ method: method, payload: payload, cb: cb }); return function () {}; };

    assert(playableVod({ vod_id: ID }) && playableVod({ source: ' https://stream.test/a.m3u8 ' }), 'a vod_id or a direct URL is playable');
    assert(!playableVod({ source: '' }) && !playableVod({ vod_id: '../../x' }) && !playableVod({ vod_id: 5 }) && !playableVod(null), 'nothing else is');

    openVods('alpha');
    lists[lists.length - 1].cb(null, [
      { id: 141228824, vod_id: ID, source: '', duration: 38717000, created_at: '2026-11-30 21:42:59', session_title: 'Volleyball', is_live: false,
        views: 32497, video: { id: 1, uuid: 'legacy-uuid' }, thumbnail: { src: 'https://web.kick.com/thumb.jpeg', srcset: '' } },
      { id: 'gated', source: '', session_title: 'Subs only' }
    ]);
    assert(vods.listAll.length === 1 && vods.hidden === 1, 'the new record is listed and the gated one stays hidden');
    assert(vods.listAll[0].vod_id === ID && vodStableId(vods.listAll[0]) === 'legacy-uuid', 'the grid keeps the vod_id and the old identity');

    vods.zone = 'grid'; vods.gridIdx = 0; vodActivate();
    assert(state.vod && state.vod.vodId === ID && !vods.open, 'picking it starts the past video');
    assert(playlists.length === 1 && playlists[0].method === 'vodPlayback' && playlists[0].payload.id === ID && playlists[0].payload.slug === 'alpha',
      'the service is asked for its playlist');
    assert(!state.hls && players.length === 0, 'no player before the playlist arrives');

    playlists[0].cb(null, { url: 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=x', manifest: MANIFEST });
    var first = players[players.length - 1];
    assert(state.hls === first && /^blob:/.test(first.source), 'the player loads the playlist text from a blob: URL');
    var text = await (await fetch(first.source)).text();
    assert(text === MANIFEST, 'and that blob is exactly the playlist the service sent');

    // A reconnect asks again (the URL expires), and a failure is retried, bounded.
    reloadVod();
    assert(playlists.length === 2 && first.destroyed && !state.hls, 'a reconnect fetches a fresh playlist');
    playlists[1].cb('timeout');
    assert(playlists.length === 3 && state.vod.retries === 2, 'a failed fetch counts as a retry and asks again');
    playlists[2].cb(null, { url: 'https://web.kick.com/m.m3u8', manifest: MANIFEST });
    var second = players[players.length - 1];
    assert(second !== first && /^blob:/.test(second.source) && second.source !== first.source, 'and plays from the new playlist');
    var revoked = false;
    try { await fetch(first.source); } catch (e) { revoked = true; }
    assert(revoked, 'the previous blob is released');

    // An answer that arrives after the viewer left is ignored.
    reloadVod();
    var late = playlists[playlists.length - 1], count = players.length;
    exitVod();
    late.cb(null, { manifest: MANIFEST });
    assert(players.length === count && !state.vod, 'a late playlist after leaving starts nothing');

    // Exhausting the retries leaves the video, as before.
    vods.list = [vods.listAll[0]];
    playVod(vods.listAll[0], vods.list, 0, 'alpha');
    for (var i = 0; i < 5 && state.vod; i++) playlists[playlists.length - 1].cb('service');
    assert(!state.vod, 'repeated failures give up instead of retrying forever');

    // Without hls.js the player gets Kick's URL itself.
    FakeHls.isSupported = function () { return false; };
    playVod(vods.listAll[0], vods.list, 0, 'alpha');
    playlists[playlists.length - 1].cb(null, { url: 'https://web.kick.com/direct.m3u8', manifest: MANIFEST });
    assert(document.getElementById('video').getAttribute('src') === 'https://web.kick.com/direct.m3u8', 'a player without hls.js is handed the URL');
    exitVod();

    // An old record with a direct URL still plays straight away.
    FakeHls.isSupported = function () { return true; };
    var before = playlists.length;
    playVod({ source: 'https://stream.test/old.m3u8', session_title: 'Old', video: { uuid: 'old' } }, null, 0, 'alpha');
    assert(playlists.length === before && players[players.length - 1].source === 'https://stream.test/old.m3u8', 'a direct URL needs no playlist fetch');
    exitVod();
  } finally {
    serviceGet = real.serviceGet; serviceRequest = real.serviceRequest; window.Hls = real.Hls;
    if (state.vod) exitVod();
    if (vods.open) closeVods();
    var v = document.getElementById('video'); v.removeAttribute('src');
  }
};
