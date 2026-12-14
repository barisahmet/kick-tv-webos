/* The removed catalogue tooltip has been replaced by prepared stream previews. */
window.runDetailsTests = async function (assert) {
  var pending = [], current = 'beta', positions = 0;
  var realFetch = fetchPreviewUrl;
  fetchPreviewUrl = function (slug, done, urgent) { pending.push({ slug: slug, done: done, urgent: urgent }); };
  state.channels.gamma = { slug: 'gamma', name: 'Gamma', live: true, title: 'Another preview' };
  var panel = document.getElementById('sidepreview');
  var controller = makePreviewCard('sidepreview', function () { return current; }, function () { positions++; });
  function ready(slug) { previewCache[slug] = { t: Date.now(), url: 'fixture:' + slug, ready: true, bitmap: fixtureFrame() }; }
  try {
    controller.update(); controller.cancel(); await fixtureWait(200);
    assert(pending.length === 0 && panel.classList.contains('hidden'), 'leaving before preview dwell avoids a request and a popup');
    controller.update(); await fixtureUntil(function () { return pending.length === 1; });
    assert(pending[0].urgent === true && panel.classList.contains('loading'), 'stable focus requests a foreground preview');
    current = 'gamma'; controller.update();
    ready('beta'); pending[0].done();
    assert(panel._frameSlug !== 'beta', 'late preview cannot paint the previous channel after focus moves');
    await fixtureUntil(function () { return pending.length === 2; });
    ready('gamma'); pending[1].done();
    assert(panel._frameSlug === 'gamma' && panel.className === '', 'decoded frame replaces the spinner for the selected channel');
    var canvas = panel.querySelector('canvas'), count = pending.length;
    controller.update();
    assert(panel.querySelector('canvas') === canvas && pending.length === count, 'same focused channel retains its prepared frame without refetching');
    current = null; controller.update();
    assert(panel.classList.contains('hidden'), 'invalid focus hides the preview');
    current = 'beta'; controller.update();
    assert(panel._frameSlug === 'beta' && panel.className === '', 'warmed channel displays immediately without a dwell');
    current = 'alpha'; controller.update();
    assert(panel.classList.contains('hidden'), 'the playing channel does not cover itself with a preview');
    current = 'gamma'; delete previewCache.gamma; controller.update();
    await fixtureUntil(function () { return pending.length === 3; });
    controller.cancel(); ready('gamma'); pending[2].done();
    assert(panel.classList.contains('hidden'), 'closing a panel invalidates its outstanding preview callback');
    // An old frame shows at once; a newer one is fetched behind it once the highlight rests.
    var withdrawn = 0;
    fetchPreviewUrl = function (slug, done, urgent) { pending.push({ slug: slug, done: done, urgent: urgent }); return function () { withdrawn++; }; };
    ready('gamma'); previewCache.gamma.t = Date.now() - PREVIEW_HOVER_REFRESH_MS - 1000;
    var oldFrame = previewCache.gamma; count = pending.length;
    current = 'gamma'; controller.update();
    assert(panel._frame === oldFrame && panel.className === '' && pending.length === count, 'an old frame shows straight away');
    await fixtureUntil(function () { return pending.length === count + 1; });
    assert(pending[count].urgent === true, 'the highlighted card asks for the current frame in the foreground');
    ready('gamma'); pending[count].done();
    assert(panel._frame === previewCache.gamma && panel._frame !== oldFrame, 'the new frame replaces the old one behind the same address');
    previewCache.beta.t = Date.now() - PREVIEW_HOVER_REFRESH_MS - 1000; count = pending.length;
    current = 'beta'; controller.update();
    await fixtureUntil(function () { return pending.length === count + 1; });
    current = 'gamma'; controller.update();
    assert(withdrawn === 1, 'moving off a row withdraws its refresh');
    previewCache.gamma.t = Date.now(); count = pending.length;
    current = 'beta'; controller.update(); current = 'gamma'; controller.update(); await fixtureWait(200);
    assert(pending.length === count, 'passing over a row faster than the settle time asks nothing');
    // Live previews: armed once the highlight rests over a still, stopped on leaving.
    var realStart = startLivePreview, realSupport = livePreviewSupport, lives = [];
    startLivePreview = function (slug, card, wanted) {
      var s = { slug: slug, at: Date.now(), wanted: wanted, stopped: 0 };
      lives.push(s); return function () { s.stopped++; };
    };
    livePreviewSupport = true; settings.livePreviews = false;
    try {
      current = 'beta'; controller.update(); await fixtureWait(200);
      assert(lives.length === 0, 'no live preview while the setting is off');
      settings.livePreviews = true;
      var landed = Date.now();
      current = 'gamma'; controller.update(); await fixtureUntil(function () { return lives.length === 1; });
      assert(lives[0].slug === 'gamma' && lives[0].wanted(), 'the live preview starts for the highlighted channel');
      assert(lives[0].at - landed >= PREVIEW_SETTLE_MS - 20 && lives[0].at - landed < PREVIEW_SETTLE_MS + 400, 'it starts as soon as the highlight settles, with no extra wait');
      current = 'beta'; controller.update();
      assert(lives[0].stopped === 1 && !lives[0].wanted(), 'moving on stops the live preview');
      await fixtureUntil(function () { return lives.length === 2; });
      controller.cancel();
      assert(lives[1].stopped === 1, 'closing the list stops it too');
      livePreviewSessionOff = true; current = 'gamma'; controller.update(); await fixtureWait(200);
      assert(lives.length === 2, 'a session where the main stream paused gets no more live previews');
    } finally { startLivePreview = realStart; livePreviewSupport = realSupport; settings.livePreviews = false; livePreviewSessionOff = false; }
    assert(positions > 0, 'visible preview states use the placement callback');
  } finally { controller.cancel(); fetchPreviewUrl = realFetch; }
};
