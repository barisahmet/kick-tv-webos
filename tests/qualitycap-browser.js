window.runQualitycapTests = async function (assert) {
  function press(code) {
    document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true, cancelable: true }));
  }
  // Use the shipped ABR and level controllers with an in-memory manifest.
  // The regular fixture replaces hls.js and blocks external requests.
  var script = document.createElement('script');
  script.src = 'hls.min.js';
  document.head.appendChild(script);
  await fixtureUntil(function () { return !!window.Hls; });
  async function channel(heights) {
    var manifest = '#EXTM3U\n' + heights.map(function (h) {
      return '#EXT-X-STREAM-INF:BANDWIDTH=' + h * 3000 + ',RESOLUTION=' +
        Math.round(h * 16 / 9) + 'x' + h + ',CODECS="avc1.4d401f,mp4a.40.2"\n' + h + '.m3u8\n';
    }).join('');
    class Loader extends Hls.DefaultConfig.loader {
      load(context, config, callbacks) {
        this.context = context;
        if (context.type !== 'manifest') throw new Error('Unexpected request for ' + context.type);
        this.stats.loaded = this.stats.total = manifest.length;
        queueMicrotask(() => callbacks.onSuccess({ url: context.url, data: manifest }, this.stats, context, null));
      }
    }
    var hls = state.hls = new Hls({ loader: Loader, autoStartLoad: false, capLevelToPlayerSize: true });
    bindQualityLevels(hls);
    var media = document.createElement('video');
    media.getBoundingClientRect = function () { return { width: 2560, height: 1440 }; };
    hls.capLevelController.media = media;
    var error;
    hls.on(Hls.Events.ERROR, function (_, data) { error = data.error || new Error(data.details); });
    hls.loadSource(location.origin + '/fixture.m3u8');
    await fixtureUntil(function () { return error || hls.levels.length === heights.length; });
    if (error) throw error;
    return hls;
  }
  function adaptive(hls, height) {
    return hls.autoLevelEnabled && hls.levels[hls.maxAutoLevel].height === height &&
      hls.nextAutoLevel <= hls.maxAutoLevel;
  }
  loadQualityPref();
  var first = await channel([360, 480, 720, 1080]);
  assert(qualityCurrentLabel() === 'Auto' && adaptive(first, 1080), 'Auto starts without a user limit');
  openQualityOpt();
  press(KEY.DOWN); press(KEY.DOWN);
  assert(qualityopt.items[qualityopt.focus].label === 'Auto up to 720p', 'the remote can focus capped Auto');
  first.nextAutoLevel = 3;
  press(KEY.OK);
  assert(!qualityopt.open && adaptive(first, 720) && localStorage.getItem('kicktv.quality') === 'auto:720',
    'OK saves the height and bounds even an already scheduled adaptive choice');
  first.autoLevelCapping = 1;
  assert(adaptive(first, 480), 'a smaller player can further restrict the maximum');
  first.autoLevelCapping = 3;
  assert(adaptive(first, 720), 'a resize cannot lift the saved cap');
  openQualityOpt();
  first.removeLevel(2);
  assert(adaptive(first, 480) && qualityopt.items[qualityopt.focus].cap === 720 &&
    document.querySelectorAll('#qualityopt-list .selected').length === 1,
    'removing 720p updates the open picker and prevents its old index from allowing 1080p');
  first.removeLevel(0);
  assert(adaptive(first, 480) && first.maxAutoLevel === 0, 'removing a lower rendition reindexes the limit again');
  closeQualityOpt();
  quality.cap = 0;
  loadQualityPref();
  var second = await channel([240, 360, 540, 1080, 1440]);
  first.trigger(Hls.Events.LEVELS_UPDATED, { levels: first.levels });
  assert(quality.cap === 720 && adaptive(second, 540), 'restored height follows a new channel and ignores stale events');
  first.destroy();
  pickQuality(qualityRows()[0]);
  assert(adaptive(second, 1440) && localStorage.getItem('kicktv.quality') === 'auto',
    'Auto restores the full size limit even if HLS reported player size during startup');
  second.destroy();

  function stream(heights) {
    state.hls = { levels: heights.map(function (height) { return { height: height }; }),
      autoLevelCapping: -1, currentLevel: -1, manualLevel: -1,
      on: function (event, fn) { if (event === Hls.Events.MANIFEST_PARSED) fn(); } };
    bindQualityLevels(state.hls);
    return state.hls;
  }
  var player = stream([360, 720, 720, 1080]);
  var caps = qualityRows().filter(function (row) { return row.cap === 720; });
  assert(caps.length === 1, 'same-height variants share one cap row');
  pickQuality(caps[0]);
  player.currentLevel = 2;
  assert(qualityDropLevel() === -1, 'the chosen limit does not trigger a quality drop alert');
  player.currentLevel = 0;
  assert(qualityDropLevel() === 0, 'a real drop below the limit still counts');
  player.levels.shift();
  applyQualityPref(true);
  assert(player.currentLevel === 0 && player.nextLevel === undefined, 'healthy playback is left alone');
  player.loadLevel = 2;
  applyQualityPref(true);
  assert(player.nextLevel === -1 && player.nextAutoLevel === 1, 'redirect an over-limit load without locking ABR');
  assert(stream([360, 1080, 720]).autoLevelCapping === 0, 'a mixed ladder cannot expose a higher intermediate level');
  assert(stream([1080, 480, 720]).currentLevel === 2, 'an unsafe first level falls back to a fitting fixed variant');
  assert(stream([1080, 1440]).currentLevel === 0 && qualityCurrentLabel() === '1080p',
    'when every level exceeds the cap the button reports the lowest available one');
  assert(stream([0, 0]).currentLevel === -1 && qualityCurrentLabel() === 'Auto', 'unknown heights leave Auto available');
  player = stream([144, 240, 360, 480, 540, 720, 1080, 1440, 2160]);
  assert(player.autoLevelCapping === 5 && qualityCurrentLabel() === '≤720p', 'the cap resumes on a compatible stream');
  pickQuality(qualityRows().filter(function (row) { return !row.auto && row.h === 144; })[0]);
  loadQualityPref();
  assert(!quality.cap && quality.sel === 144 && player.currentLevel === 0, 'fixed choices clear the saved cap');
  openQualityOpt();
  var list = document.getElementById('qualityopt-list');
  assert(list.querySelector('.focused.selected').getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1,
    'reopening a long picker reveals the selected fixed resolution');
  closeQualityOpt();
  state.hls = null;
  assert(qualityRows().length === 1, 'native playback offers no HLS cap controls');
};
