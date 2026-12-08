/* The remote drives the real key handler and Go live seek against a local media fixture. */
window.runDelayedokTests = async function (assert) {
  var video = document.getElementById('video');
  var overlay = document.getElementById('overlay');
  var badge = document.getElementById('watch-status');
  var oldVod = state.vod;
  var oldHls = state.hls;
  var oldPlay = playVideo;
  var ranges = { length: 1, start: function () { return 1; }, end: function () { return 155; } };
  var media = { readyState: 4, paused: false, currentTime: 85, videoHeight: 720, seekable: ranges };
  function press(code) {
    document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true, cancelable: true }));
  }
  try {
    Object.keys(media).forEach(function (name) {
      Object.defineProperty(video, name, { configurable: true, writable: true, value: media[name] });
    });
    state.hls = { liveSyncPosition: 140 };
    state.channels.alpha.startedAt = new Date(Date.now() - 3600000).toISOString();
    playVideo = function () {};
    startWatchStatus();
    function checkBadge(expected, message) {
      video.dispatchEvent(new Event('resize'));
      assert(!badge.classList.contains('hidden') && badge.textContent === expected, message);
    }
    checkBadge('55s behind · 720p', 'badge displays seconds behind the HLS sync position and decoded video height');
    state.vod = { liveRewind: false };
    checkBadge('Recording · 720p', 'a past video is identified as a recording');
    state.vod.liveRewind = true;
    checkBadge('Rewound live stream · 720p', 'a rewound live recording has a distinct status');
    state.vod = null;
    video.paused = true;
    checkBadge('Paused · 720p', 'paused playback does not show live status');
    video.paused = false;
    overlay.className = 'hidden';
    press(KEY.OK);
    assert(video.currentTime === 140, 'one OK on a delayed stream jumps to the HLS live sync position');

    hideLiveBar();
    overlay.className = 'hidden';
    video.currentTime = 138;
    checkBadge('Live · 720p', 'the live status identifies playback near the sync position');
    press(KEY.OK);
    assert(video.currentTime === 138 && liveBarVisible() && liveBar.focused, 'near the live edge OK still opens the timeline without seeking');
    press(KEY.OK);
    assert(!liveBarVisible(), 'at the edge another OK still closes the timeline');

    video.currentTime = 85;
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
