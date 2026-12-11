/* Exercise all startup hooks with a cold transport and a saved profile. */
window.runStartupTests = async function (assert) {
  var calls = [], playTarget = null, original = play;
  fixtureStore['kicktv.added'] = JSON.stringify(['alpha', 'beta', 'gamma']);
  fixtureStore['kicktv.last'] = 'beta';
  fixtureStore['kicktv.pinned'] = '["alpha"]';
  fixtureStore['kicktv.channelcache'] = JSON.stringify({version: 1, order: ['alpha'], channels: {
    alpha: {slug: 'alpha', live: true, name: 'Cached Alpha', viewers: 100}
  }});
  document.getElementById('video').style.display = 'none';
  UIWork.setTransport(function (path, cb) {
    calls.push({ slug: path.split('/').pop(), cb: cb });
  });
  play = function (slug) { playTarget = slug; };
  fixtureBoot();
  assert(state.ready && state.order.length === 3 && state.channels.alpha.name === 'Cached Alpha', 'cached channels and placeholders are usable synchronously');
  await fixtureUntil(function () { return calls.length === 3; });
  assert(calls[0].slug === 'beta' && calls[1].slug === 'alpha', 'last and pinned channels have first priority');
  function live(call) {
    call.cb(null, { user: { username: call.slug }, livestream: { is_live: true }, playback_url: 'https://example.invalid/fake' });
  }
  live(calls[1]); await fixtureWait(40);
  assert(!playTarget, 'a fast pin does not overtake the last channel');
  live(calls[0]); await fixtureWait(50);
  assert(playTarget === 'beta' && fetchInFlight, 'play starts before the final channel replies');
  calls[2].cb(404);
  await fixtureUntil(function () { return !fetchInFlight; });
  assert(state.channels.gamma.unavailable && state.ready, 'one missing channel does not block startup');
  stopPlayerPoll(); play = original;
};
