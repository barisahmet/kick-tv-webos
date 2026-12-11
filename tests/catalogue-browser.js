/* Synthetic service, media clock and favorite replies. No real playback. */
window.runCatalogueTests = async function (assert) {
  var real = { Hls: window.Hls, setInterval: window.setInterval, serviceGet: serviceGet, apiGet: apiGet, attachVod: attachVod, play: play,
    recover: recoverPlayback, warm: warmPreviews, call: Platform.call,
    fetch: fetchFavorites, setTimeout: window.setTimeout };
  var video = document.getElementById('video'), calls = [], live = [], lookups = [];
  var item = { id: 9, video: { uuid: 'legacy-9' }, vod_id: 'modern-id-9', source: '',
    duration: 4500000, session_title: 'Coastal time trial', created_at: new Date().toISOString() };
  function partial(list) { list.cataloguePartial = true; return list; }
  function raw(live) { return { user: { username: 'Fixture' }, livestream: live ? { is_live: true } : null,
    playback_url: live ? 'https://fixture.invalid/stream' : '' }; }
  function clearCache() { vodCatalogueCache = {}; vodCatalogueOrder = []; }
  function prop(key, value) { Object.defineProperty(video, key, { configurable: true, writable: true, value: value }); }
  function emptyProgress() { writeVodProgress({ version: 1, items: {} }); }
  try {
    state.current = null;
    serviceGet = function (path, cb) {
      var call = { path: path, cb: cb }; calls.push(call);
      return { cancel: function () { call.cancelled = true; } };
    };
    attachVod = function () {};
    warmPreviews = function () {};
    saveLastVod('alpha', item, 'Alpha');
    writeVodProgress({ version: 1, items: { 'alpha:legacy-9': { position: 1800, duration: 4500, updated: 2,
      title: Array(15).join('A very long recording title '), name: 'Alpha' } } });
    var outcome;
    resumeLastVodAtStartup(function (ok, retry) { outcome = !ok && retry; });
    calls.shift().cb(null, partial([{ video: item.video, source: '' }]));
    assert(outcome && loadLastVod().id === 'legacy-9', 'new endpoint outage retains the last recording');
    resumeLastVodAtStartup(function (ok, retry) { outcome = !ok && retry; });
    calls.shift().cb(null, partial([{ id: item.vod_id, vod_id: item.vod_id }]));
    assert(outcome && loadLastVod().id === 'legacy-9', 'legacy outage never treats a missing alias as deletion');
    openSavedVod('alpha', 'legacy-9'); calls.shift().cb(null, partial([]));
    assert(!state.vod && savedVodPosition('alpha:legacy-9') === 1800 && !cachedCatalogue('alpha'), 'partial Home lookup preserves 30:00 and never warms complete cache');
    openSavedVod('alpha', 'legacy-9'); calls.shift().cb(null, [item]);
    assert(state.vod.resumeAt === 1800 && state.vod.vodId === item.vod_id, 'Home resumes at 30:00 after both sources recover');
    returnToIdle(); closeSidebar();
    writeVodProgress({ version: 1, items: { 'alpha:modern-id-9': { position: 1800, duration: 4500, updated: 2 } } });
    saveLastVod('alpha', { id: item.vod_id }, 'Alpha');
    resumeLastVodAtStartup(function (ok) { outcome = ok; });
    assert(outcome && state.vod.resumeAt === 1800 && state.vod.key === 'alpha:modern-id-9' && !calls.length,
      'startup matches a modern ID against merged cached metadata and reuses the saved progress key');
    assert(state.vod.markerId === item.vod_id && loadLastVod().id === item.vod_id,
      'merged recording uses its actual progress identity for the startup marker');
    openWhatToWatch('resume'); removeWtwResume();
    assert(!loadLastVod(), 'removing the merged recording clears its startup marker');
    closeWhatToWatch(); returnToIdle(); closeSidebar(); clearCache();
    vodProgressMemo = null;
    resumeLastVodAtStartup(function (ok) { outcome = ok; });
    assert(!outcome && !state.vod && !calls.length && !listResumableVods(Infinity).length &&
      savedVodPosition('alpha:modern-id-9') === 1800, 'relaunch after dismissal preserves 30:00 without opening the recording');
    saveLastVod('alpha', { id: 'legacy-9' }, 'Alpha');
    resumeLastVodAtStartup(function (ok) { outcome = ok; });
    calls.shift().cb(null, [item]);
    assert(!outcome && !state.vod && !loadLastVod() && savedVodPosition('alpha:modern-id-9') === 1800,
      'an older alias marker cannot resurrect an already dismissed recording');
    playVod(item, [item], 0, 'alpha');
    assert(state.vod.resumeAt === 1800, 'explicit replay of the dismissed recording still resumes at 30:00');
    returnToIdle(); closeSidebar(); clearCache();
    emptyProgress(); clearCache();
    var direct = { id: 'legacy-direct', source: 'https://fixture.invalid/direct.m3u8' };
    openVods('partial-channel'); calls.shift().cb(null, partial([direct]));
    vods.gridIdx = 1; vodActivate(); var retry = calls.shift();
    vods.gridIdx = 0; vodActivate(); var activation = calls.shift();
    assert(!retry.cancelled && vods.loading, 'opening a partial direct row does not cancel a running catalogue retry');
    activation.cb('timeout'); retry.cb('timeout');
    assert(!vods.loading && vods.error, 'failed link lookup and failed grid retry restore an actionable retry');
    vods.gridIdx = 1; vodActivate(); retry = calls.shift();
    vods.gridIdx = 0; vodActivate(); activation = calls.shift(); vods.gridIdx = 1;
    activation.cb(null, [direct]);
    assert(!state.vod && vods.open && !retry.cancelled, 'moving away from a pending direct recording does not consume its grid retry');
    retry.cb(null, [direct]);
    assert(!vods.loading && !vods.error && vods.list.length === 1, 'grid can retry successfully after overlapping requests');
    closeVods();
    state.current = null; settings.autoadvance = true;
    var owner = state.vod = { slug: 'next-channel', key: 'next-channel:first', ending: true, completed: true,
      queue: [{ id: 'first' }, { id: direct.id, direct: true }], queueIndex: 0 };
    function pendingNext() { advanceVodOrExit(); playVodNext(); return calls.shift(); }
    var next = pendingNext(); openWhatToWatch('resume'); next.cb(null, [direct]);
    assert(state.vod === owner && wtw.open && vodNext.waitOwner === owner, 'late auto-next link cannot close Library');
    closeWhatToWatch(); state.sidebarOpen = true; tickVodNextWait();
    assert(!vodNext.open && vodNext.waitOwner === owner, 'deferred countdown also waits for Channels');
    state.sidebarOpen = false; tickVodNextWait();
    assert(vodNext.open, 'the countdown is offered again when menus close');
    playVodNext(); next = calls.shift(); settings.open = true; next.cb(null, [direct]);
    assert(state.vod === owner && vodNext.waitOwner === owner, 'late link under Settings defers instead of starting');
    settings.open = false; next = pendingNext();
    state.sidebarOpen = true; next.cb(null, [direct]);
    assert(state.vod === owner && vodNext.waitOwner === owner, 'late link under Channels also defers');
    state.sidebarOpen = false; next = pendingNext();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange')); delete document.hidden;
    next.cb(null, [direct]);
    assert(next.cancelled && state.vod === owner && vodNext.waitOwner === owner, 'suspend cancels the link request and reoffers on return');
    next = pendingNext(); prop('ended', false); video.dispatchEvent(new Event('seeking')); delete video.ended;
    next.cb(null, [direct]);
    assert(next.cancelled && state.vod === owner && !owner.completed && !vodNext.waitOwner, 'seeking back cancels a pending auto-next link');
    owner.completed = owner.ending = true; next = pendingNext(); teardownVideo(); state.vod = null; next.cb(null, [direct]);
    assert(next.cancelled && !state.vod, 'teardown invalidates auto-next even if its callback still arrives');
    state.current = null; state.channels = {}; state.order = [];
    clearLastVod(); localStorage.removeItem('kicktv.last');
    var favs = [];
    for (var i = 0; i < 60; i++) favs.push('channel-' + i);
    lsSet('kicktv.added', favs); savePinned([favs[1], favs[2]]);
    state.ready = false; startupAbandoned = false;
    play = function (slug, keep) { state.current = slug; live.push({ slug: slug, keep: keep }); };
    apiGet = function (slug, cb) { lookups.push({ slug: slug, cb: cb }); };
    startDirectory(); stopPlayerPoll();
    assert(state.ready && state.order.length === 60 && state.channels[favs[0]].loading && !live.length,
      'all 60 Channels are available to input before the first network reply');
    var moreViewers = raw(true); moreViewers.livestream.viewer_count = 300;
    lookups[0].cb(null, raw(true));
    assert(live.length === 0, 'the first live pin waits for the remaining pins');
    lookups[1].cb(null, moreViewers);
    assert(live.length === 1 && live[0].slug === favs[2] && fetchInFlight, 'the busiest live pin starts before unrelated replies, preserving channel order');
    for (i = 2; i < 60; i++) lookups[i].cb(null, raw(false));
    assert(!fetchInFlight, 'the rest of the refresh completes normally');
    lookups = []; state.current = null;
    startDirectory(); cancelStartupChoice();
    for (i = 0; i < 60; i++) lookups[i].cb(null, raw(true));
    assert(!state.current && live.length === 1, 'a manual action suppresses all pending automatic choices');
    clearCache(); state.current = null; startupAbandoned = false; live = []; lookups = [];
    lsSet('kicktv.added', ['alpha', 'beta']); savePinned(['beta']); saveLast('alpha');
    saveLastVod('alpha', item, 'Alpha');
    startDirectory();
    lookups[1].cb(null, raw(true)); lookups[0].cb(null, raw(true));
    assert(!live.length, 'live selections wait while a saved recording has priority');
    calls.shift().cb(null, partial([]));
    assert(live[0].slug === 'alpha' && live[0].keep && loadLastVod().id === 'legacy-9',
      'partial recording lookup falls back to the prior live channel and preserves its marker');
    clearLastVod(); state.current = null; live = []; lookups = [];
    startDirectory(); lookups[0].cb(null, raw(false)); lookups[1].cb(null, raw(false));
    assert(!live.length && document.getElementById('home').className === '', 'no live favorites shows the original home tiles');
    state.current = 'alpha'; PB.active = true; PB.session = 1; PB.userPaused = false;
    prop('paused', false); prop('currentTime', 21); prop('seeking', false);
    var timer, recoveries = 0, fetches = 0;
    recoverPlayback = function () { recoveries++; };
    fetchFavorites = function (done) { fetches++; done(); };
    window.setTimeout = function (fn, ms) { if (ms === 2400) { timer = fn; return 101; } return real.setTimeout.call(window, fn, ms); };
    refreshOnReturn(); refreshOnReturn(); video.currentTime = 22; timer();
    assert(!recoveries && fetches === 1, 'duplicate foreground and online events preserve a moving decoder and refresh once');
    checkPlaybackOnReturn(); PB.session++; timer();
    assert(!recoveries, 'an old health check ignores a replacement session');
    checkPlaybackOnReturn(); timer();
    assert(recoveries === 1, 'a frozen clock recovers once');
    var starts = 0;
    prop('play', function () { starts++; });
    video.paused = true; PB.userPaused = true; checkPlaybackOnReturn();
    assert(!returnCheckTimer && recoveries === 1 && !starts, 'a deliberate pause stays paused');
    PB.userPaused = false; checkPlaybackOnReturn(); checkPlaybackOnReturn();
    assert(returnCheckTimer && starts === 1, 'a TV-imposed pause attempts one in-place resume');
    video.currentTime++; video.paused = false; timer();
    assert(recoveries === 1, 'the existing decoder continues after an in-place resume');
    video.paused = true; checkPlaybackOnReturn(); timer();
    assert(recoveries === 2, 'a rejected or stalled in-place resume rebuilds the decoder');
    checkPlaybackOnReturn(); PB.userPaused = true; timer();
    assert(recoveries === 2, 'pause during the progress check is respected');
    var watchdogTick, pausedStarts = starts;
    window.setInterval = function (fn) { watchdogTick = fn; return 0; };
    startWatchdog('alpha'); window.setInterval = real.setInterval;
    watchdogTick();
    assert(starts === pausedStarts && !returnCheckTimer, 'watchdog does not override an explicit pause');
    PB.userPaused = false; watchdogTick();
    assert(starts === pausedStarts + 1 && returnCheckTimer, 'watchdog retries when the OS pauses without a foreground event');
    video.paused = false; video.currentTime++; timer(); stopWatchdog();
    PB.reconnectTimer = 102; checkPlaybackOnReturn();
    assert(recoveries === 3 && !PB.reconnectTimer, 'a known failure skips the progress delay');
    recoverPlayback = real.recover;
    function MockHls() { this.handlers = {}; }
    MockHls.isSupported = function () { return true; };
    MockHls.ErrorTypes = { NETWORK_ERROR: 'network' };
    MockHls.Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest', FRAG_BUFFERED: 'frag' };
    MockHls.prototype.on = function (event, fn) { this.handlers[event] = fn; };
    MockHls.prototype.loadSource = MockHls.prototype.attachMedia = MockHls.prototype.destroy = function () {};
    window.Hls = MockHls;
    lookups = []; attachStream('alpha', 'https://fixture.invalid/live');
    var beforePause = starts;
    PB.userPaused = true; video.paused = true;
    state.hls.handlers.error(null, { fatal: true, type: 'network', details: 'manifestLoadError' });
    assert(!lookups.length && starts === beforePause && PB.userPaused, 'fatal HLS failure cannot resume a deliberate pause');
    playVideo(video);
    assert(lookups.length === 1, 'explicit Play requests the deferred recovery once');
    PB.userPaused = true; lookups.shift().cb(null, raw(true));
    assert(starts === beforePause && PB.userPaused, 'a pause during a pending reload prevents automatic playback');
    playVideo(video); lookups.shift().cb(null, raw(true));
    assert(starts === beforePause + 1 && !PB.userPaused, 'explicit Play after a deferred reload resumes playback once');
    stopWatchdog(); stopFreezeGuard(); window.Hls = real.Hls;
    var sent = [], delivered = 0;
    Platform.call = function (method, payload, timeout, done) {
      sent.push({ method: method, payload: payload, done: done }); return function () {};
    };
    UIWork.setTransport(serviceTransport);
    var handle = real.serviceGet('/api/v2/channels/alpha/videos', function () { delivered++; });
    await fixtureUntil(function () { return sent.length; });
    handle.cancel(); sent[0].done(null, JSON.stringify({ ok: true, status: 200, body: '[]' }));
    assert(!delivered && sent[1].method === 'cancelOperation' && sent[0].payload.operationId === sent[1].payload.operationId &&
      !UIWork.stats().active, 'cancellation releases the queue and stops the same upstream operation');
  } finally {
    window.setTimeout = real.setTimeout; window.setInterval = real.setInterval; window.Hls = real.Hls;
    stopWatchdog(); stopFreezeGuard(); delete video.play;
    delete video.currentTime; delete video.paused; delete video.seeking;
    stopPlayerPoll(); cancelReturnCheck();
    serviceGet = real.serviceGet; apiGet = real.apiGet; attachVod = real.attachVod; play = real.play;
    recoverPlayback = real.recover; warmPreviews = real.warm;
    Platform.call = real.call; fetchFavorites = real.fetch;
  }
};
