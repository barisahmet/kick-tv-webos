/* Exercise the same remote handler for channel alerts, deliberate seeks and drift. */
window.runOkpriorityTests = function (assert) {
  var video = document.getElementById('video');
  var oldPlay = play, oldPlayVideo = playVideo, oldHls = state.hls, selected = '';
  var range = { length: 1, start: function () { return 0; }, end: function () { return 180; } };
  var media = {
    readyState: 4, paused: false, currentTime: 100, seekable: range, buffered: range
  };
  function press(code) {
    document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true, cancelable: true }));
  }
  try {
    Object.keys(media).forEach(function (key) {
      Object.defineProperty(video, key, { configurable: true, writable: true, value: media[key] });
    });
    state.hls = { liveSyncPosition: 160 };
    state.channels.alpha.startedAt = new Date(Date.now() - 3600000).toISOString();
    playVideo = function () {};
    play = function (slug) { selected = slug; };
    settings.alerts = 'all';
    notifyOnline([{ slug: 'beta', name: 'Beta' }]);
    assert(state.notifyCurrent && document.querySelector('#notify .nhint'), 'a live alert offers OK during a delay');
    press(KEY.OK);
    assert(selected === 'beta' && !state.notifyCurrent && video.currentTime === 100,
      'OK accepts the visible alert without seeking the delayed picture');

    video.currentTime = 160;
    press(KEY.OK);
    assert(liveBar.focused && liveBarVisible(), 'OK at the edge focuses the live timeline');
    video.currentTime = 100;
    press(KEY.OK);
    assert(!liveBarVisible() && video.currentTime === 100, 'OK closes a focused timeline even after playback drifts');
    press(KEY.OK);
    assert(video.currentTime === 160, 'OK catches up when the viewer has no other action pending');

    press(KEY.OK);
    press(KEY.LEFT);
    press(KEY.OK);
    assert(Math.abs(video.currentTime - 130) < 1, 'the first step back seeks within the live buffer');
    press(KEY.LEFT);
    assert(liveSeek.base !== null && liveSeek.delta === -30, 'a further step back is pending while behind');
    press(KEY.OK);
    assert(liveSeek.base === null && Math.abs(video.currentTime - 100) < 1,
      'OK applies the pending seek instead of cancelling it and jumping to live');
    press(KEY.BACK);
    press(KEY.OK);
    assert(liveBar.focused && liveBarVisible() && Math.abs(video.currentTime - 100) < 1,
      'the D-pad reopens the timeline after a deliberate rewind without losing the chosen position');
    press(KEY.RIGHT);
    press(KEY.RIGHT);
    press(KEY.OK);
    assert(video.currentTime === 160, 'the D-pad can return to live from the rewound timeline');
    press(KEY.BACK);
    video.currentTime = 100;
    press(KEY.OK);
    assert(video.currentTime === 160, 'a later delay again allows one-press catch-up');
    press(KEY.OK);
    press(KEY.LEFT);
    press(KEY.OK);
    press(KEY.BACK);
    video.currentTime = 158;
    video.dispatchEvent(new Event('timeupdate'));
    video.currentTime = 100;
    press(KEY.OK);
    assert(video.currentTime === 160, 'catch-up also works after the player automatically returns to the edge');

    PB.userSeekUntil = 0;
    Object.defineProperty(video, 'currentTime', {
      configurable: true, get: function () { return 100; }, set: function () { throw new Error('seek rejected'); }
    });
    press(KEY.OK);
    assert(liveBar.focused && liveBarVisible() && !PB.userSeekUntil,
      'a rejected catch-up opens the timeline without suppressing playback recovery');
    press(KEY.LEFT);
    assert(liveSeek.delta === -30, 'the remote can still use the timeline after a rejected catch-up');
    press(KEY.BACK);
    Object.defineProperty(video, 'currentTime', {
      configurable: true, get: function () { return 100; }, set: function () {}
    });
    press(KEY.OK);
    assert(liveBar.focused && liveBarVisible(), 'a silently ignored catch-up also leaves OK available');
  } finally {
    hideLiveBar();
    play = oldPlay;
    playVideo = oldPlayVideo;
    state.hls = oldHls;
    Object.keys(media).forEach(function (key) { delete video[key]; });
  }
};
