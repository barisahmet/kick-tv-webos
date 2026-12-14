/* The remote drives the real key handler and Go live seek against a local media fixture. */
window.runDelayedokTests = async function (assert) {
  var video = document.getElementById('video');
  var overlay = document.getElementById('overlay');
  var badge = document.getElementById('ov-live');
  var oldVod = state.vod;
  var oldHls = state.hls;
  var oldPlay = playVideo;
  var ranges = { length: 1, start: function () { return 1; }, end: function () { return 155; } };
  var media = { readyState: 4, paused: false, currentTime: 85, videoHeight: 480, seekable: ranges };
  function press(code) {
    document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true, cancelable: true }));
  }
  try {
    Object.keys(media).forEach(function (name) {
      Object.defineProperty(video, name, { configurable: true, writable: true, value: media[name] });
    });
    state.hls = { liveSyncPosition: 140, levels: [{height: 720}, {height: 1080}], currentLevel: 1, loadLevel: 0 };
    state.channels.alpha.startedAt = new Date(Date.now() - 3600000).toISOString();
    playVideo = function () {};
    showOverlay(state.channels.alpha);
    function checkBadge(expected, message) {
      video.dispatchEvent(new Event('timeupdate'));
      assert(overlay.contains(badge) && badge.offsetWidth > 0 && badge.textContent === expected, message);
    }
    checkBadge('55s behind · 1080p', 'the playing HLS level takes precedence over a stale Tizen height and pending switch');
    state.hls.currentLevel = -1;
    checkBadge('55s behind', 'an unknown playing level never advertises the loading level or stale height');
    state.hls.currentLevel = 0;
    checkBadge('55s behind · 720p', 'the chip follows an HLS switch even without a video resize');
    video.paused = true;
    checkBadge('Paused · 720p', 'paused playback does not show live status');
    video.paused = false;
    settings.dim = true; settings.dimScope = 'video'; settings.dimStrength = 0.8; applyDim();
    assert(overlay.style.filter === 'brightness(0.2)', 'video dim also dims the status chip');
    settings.dimScope = 'all'; applyDim();
    assert(!overlay.style.filter, 'dim everything does not double-dim the chip');
    settings.dim = false; applyDim();
    await fixtureWait(4000);
    await fixtureUntil(function () { return getComputedStyle(overlay).opacity === '0'; });
    assert(overlay.classList.contains('hidden') && getComputedStyle(overlay).opacity === '0',
      'the status disappears with the idle info bar');
    press(KEY.OK);
    assert(video.currentTime === 140, 'one OK on a delayed stream jumps to the HLS live sync position');

    hideLiveBar();
    overlay.className = 'hidden';
    video.currentTime = 138;
    press(KEY.OK);
    assert(badge.textContent === 'LIVE · 720p', 'opening the info bar immediately refreshes the current status');
    assert(video.currentTime === 138 && liveBarVisible() && liveBar.focused, 'near the live edge OK still opens the timeline without seeking');
    press(KEY.OK);
    assert(!liveBarVisible(), 'at the edge another OK still closes the timeline');

    video.seekable = {
      length: 2, start: function (i) { return i ? 110 : 1; }, end: function (i) { return i ? 155 : 70; }
    };
    video.currentTime = 85;
    press(KEY.OK);
    assert(liveBar.focused && video.currentTime === 85 && badge.textContent === 'Playing · 720p',
      'OK opens the timeline when the playhead is in a gap before the sync range');
    press(KEY.BACK);
    video.currentTime = 55;
    press(KEY.OK);
    assert(liveBar.focused && video.currentTime === 55, 'OK cannot jump across a gap into another range');
    press(KEY.BACK);
    video.currentTime = 115;
    press(KEY.OK);
    assert(video.currentTime === 140, 'OK catches up once both positions are in the same range');
    video.seekable = ranges;
    video.currentTime = 85;
    state.hls.liveSyncPosition = null;
    press(KEY.OK);
    assert(liveBar.focused && video.currentTime === 85 && badge.textContent === 'Playing · 720p',
      'missing sync cannot convert playlist hold-back into a delay or steal OK');
    state.hls.liveSyncPosition = 205;
    checkBadge('Playing · 720p', 'a sync position outside the playhead range is not an actionable delay');
    state.hls = null;
    checkBadge('Playing · 480p', 'native playback uses videoHeight and leaves unknown delay unlabelled');
    press(KEY.OK);
    press(KEY.OK);
    assert(liveBar.focused && video.currentTime === 85, 'native playback opens the timeline instead of chasing the raw playlist end');
    press(KEY.BACK);
    state.vod = { slug: 'alpha', name: 'Alpha', title: 'Past video' };
    showVodOverlay();
    video.dispatchEvent(new Event('resize'));
    assert(!badge.offsetWidth, 'past videos keep the live chip hidden');
    hideVodControls();
    document.getElementById('player').removeAttribute('data-vod');
    state.vod = null;
    state.hls = { liveSyncPosition: 140, currentLevel: 0, levels: [{height: 720}] };
    showOverlay(state.channels.alpha);
    checkBadge('55s behind · 720p', 'returning to the live player restores the chip');
    press(KEY.LEFT);
    assert(state.sidebarOpen, 'remote opens the sidebar while playback is delayed');
    for (var i = 0; i < state.sideItems.length && state.sideItems[state.sideFocus].type !== 'add'; i++) press(KEY.DOWN);
    press(KEY.OK);
    assert(state.mode === 'add' && video.currentTime === 85, 'OK activates Add channel in the sidebar without moving delayed playback');
  } finally {
    state.vod = oldVod;
    state.hls = oldHls;
    playVideo = oldPlay;
    Object.keys(media).forEach(function (name) { delete video[name]; });
  }
};
