const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { webcrypto } = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '../app/js/platform.js'), 'utf8');

// A page context with hand-driven timers and XMLHttpRequest. `extra` adds globals
// (a Luna bridge, or a fake `tizen`).
function load(extra = {}) {
  const timers = [], xhrs = [];
  let now = 1000;
  function XMLHttpRequest() { this.headers = {}; this.aborted = false; xhrs.push(this); }
  XMLHttpRequest.prototype.open = function (method, url) { this.method = method; this.url = url; };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) { this.headers[k] = v; };
  XMLHttpRequest.prototype.send = function (body) { this.body = body; };
  XMLHttpRequest.prototype.abort = function () { this.aborted = true; };
  XMLHttpRequest.prototype.answer = function (status, text) { this.status = status; this.responseText = text; this.onload(); };
  XMLHttpRequest.prototype.fail = function () { this.onerror(); };
  const ctx = {
    XMLHttpRequest, JSON, Uint8Array, Object, Array, String,
    Date: { now: () => now },
    crypto: webcrypto,
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: t => { if (t) t.cleared = true; },
    ...extra
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(source + '\nthis.Platform = Platform;', ctx);
  // Runs the pending timers set for at most `upTo` ms (all of them by default).
  function runTimers(upTo = Infinity) {
    if (upTo !== Infinity) now += upTo;
    const due = timers.filter(t => !t.cleared && !t.ran && t.ms <= upTo);
    due.forEach(t => { t.ran = true; t.fn(); });
    return due.length;
  }
  return { ctx, Platform: ctx.Platform, timers, xhrs, runTimers, advance: ms => { now += ms; } };
}

function fakeTizen({ launchFails = false, missingKeys = [] } = {}) {
  const t = { launches: [], registered: [], exited: 0 };
  t.tizen = {
    application: {
      getCurrentApplication: () => ({ appInfo: { packageId: 'brsKickTV1' }, exit: () => { t.exited++; } }),
      launchAppControl: (control, appId, ok, fail) => { t.launches.push({ control, appId, ok, fail }); if (launchFails) fail(Error('no')); }
    },
    ApplicationControl: function (operation, uri, mime, category, data) { this.operation = operation; this.data = data; },
    ApplicationControlData: function (key, value) { this.key = key; this.value = value; },
    tvinputdevice: {
      registerKey: name => { if (missingKeys.includes(name)) throw Error('no such key'); t.registered.push(name); },
      getKey: name => name === 'ColorF0Red' ? { name, code: 9403 } : null
    }
  };
  return t;
}

test('a desktop browser counts as webOS, with no service to ask', () => {
  const { Platform } = load();
  assert.equal(Platform.name, 'webos');
  assert.equal(Platform.keys.BACK, 461);
  assert.equal(Platform.keys.RED, 403);
  assert.equal(Platform.keys.PLAYPAUSE, -1);
  const got = [];
  const cancel = Platform.call('fetch', { path: '/api/x' }, 12000, (err, text) => got.push([err, text]));
  assert.deepEqual(got, [['nobridge', undefined]]);
  assert.equal(cancel, undefined);
});

test('webOS calls go over the Luna bus and pass the answer through unparsed', () => {
  const bridges = [];
  function PalmServiceBridge() { bridges.push(this); this.call = (url, params) => { this.url = url; this.params = params; }; this.cancel = () => { this.cancelled = true; }; }
  const { Platform, timers } = load({ PalmServiceBridge });
  const got = [];
  const cancel = Platform.call('chatConnection', { channelId: 7 }, 12000, (err, text) => got.push([err, text]));
  assert.equal(bridges[0].url, 'luna://com.barisahmet.kicktv.service/chatConnection');
  assert.equal(bridges[0].params, '{"channelId":7}');
  assert.equal(timers[0].ms, 12000);
  bridges[0].onservicecallback('{"ok":true}');
  bridges[0].onservicecallback('{"ok":false}');            // a second answer is ignored
  assert.deepEqual(got, [[null, '{"ok":true}']]);
  assert.equal(timers[0].cleared, true);
  assert.equal(typeof cancel, 'function');
});

test('webOS: a call times out, can be cancelled, and reports a bridge that throws', () => {
  const bridges = [];
  let throwOnCall = false;
  function WebOSServiceBridge() { bridges.push(this); this.call = () => { if (throwOnCall) throw Error('x'); }; this.cancel = () => { this.cancelled = true; }; }
  const { Platform, runTimers } = load({ WebOSServiceBridge });
  const got = [];
  Platform.call('status', {}, 8000, err => got.push(err));
  runTimers();
  assert.deepEqual(got, ['timeout']);

  const quiet = [];
  const cancel = Platform.call('status', {}, 8000, err => quiet.push(err));
  cancel();
  bridges[1].onservicecallback('{"ok":true}');
  runTimers();
  assert.deepEqual(quiet, []);
  assert.equal(bridges[1].cancelled, true);

  throwOnCall = true;
  const failed = [];
  const after = Platform.call('status', {}, 8000, err => failed.push(err));
  assert.deepEqual(failed, ['callfail']);
  assert.equal(typeof after, 'function');                  // as before: a cancel function even then
});

test('Samsung is picked when tizen is there, with its own key codes and keys registered', () => {
  const t = fakeTizen({ missingKeys: ['MediaPlayPause'] });
  const { Platform } = load({ tizen: t.tizen });
  assert.equal(Platform.name, 'tizen');
  assert.equal(Platform.keys.BACK, 10009);
  assert.equal(Platform.keys.RED, 9403);                    // the code the TV reports wins
  assert.equal(Platform.keys.GREEN, 404);                   // and the usual code stands in when it reports none
  assert.equal(Platform.keys.PLAYPAUSE, 10252);
  assert.equal(Platform.keys.N0, 48);
  for (const name of ['ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'MediaPlay', 'MediaPause',
    'MediaStop', 'MediaRewind', 'MediaFastForward', '0', 'ChannelUp', 'ChannelDown']) {
    assert.ok(t.registered.includes(name), name + ' registered');
  }
  Platform.exit();
  assert.equal(t.exited, 1);
});

// Answers the startup status poll, so the service counts as up.
function serviceUp(t, xhrs, launch = 0) {
  t.launches[launch].ok();
  const poll = xhrs[xhrs.length - 1];
  assert.match(poll.url, /\/status$/);
  poll.answer(200, '{"ok":true}');
}

test('Samsung: the service starts at once with a fresh key; until it is up, fetch asks kick.com itself', () => {
  const t = fakeTizen();
  const { Platform, xhrs, runTimers } = load({ tizen: t.tizen });
  assert.equal(t.launches.length, 1);                       // started with the app, before any call
  const launch = t.launches[0];
  assert.equal(launch.appId, 'brsKickTV1.KickService');
  assert.equal(launch.control.operation, 'http://tizen.org/appcontrol/operation/service');
  assert.equal(launch.control.data[0].key, 'key');
  const key = launch.control.data[0].value[0];
  assert.match(key, /^[A-Za-z0-9]{24}$/);

  // Still starting: the channel list does not wait for it.
  const early = [];
  Platform.call('fetch', { path: '/api/v2/channels/xqc', compact: true }, 12000, (err, text) => early.push([err, text]));
  assert.equal(xhrs[0].method, 'GET');
  assert.equal(xhrs[0].url, 'https://kick.com/api/v2/channels/xqc');
  xhrs[0].answer(200, '{"slug":"xqc"}');
  assert.deepEqual(JSON.parse(early[0][1]), { ok: true, status: 200, body: '{"slug":"xqc"}' });

  // 7TV needs the service, so it waits for it.
  const emotes = [];
  Platform.call('sevenTv', { global: true }, 12000, (err, text) => emotes.push([err, text]));
  assert.equal(xhrs.length, 1);

  launch.ok();
  assert.equal(xhrs[1].url, 'http://127.0.0.1:8763/' + key + '/status');
  xhrs[1].fail();                                           // not listening yet
  runTimers(250);
  assert.equal(xhrs[2].url, 'http://127.0.0.1:8763/' + key + '/status');
  xhrs[2].answer(200, '{"ok":true}');
  const ask = xhrs[3];
  assert.equal(ask.method, 'POST');
  assert.equal(ask.url, 'http://127.0.0.1:8763/' + key + '/sevenTv');
  assert.equal(ask.headers['Content-Type'], 'text/plain;charset=UTF-8');   // no CORS preflight
  assert.deepEqual(JSON.parse(ask.body), { global: true });
  ask.answer(200, '{"ok":true,"status":200,"body":"{}"}');
  assert.deepEqual(emotes, [[null, '{"ok":true,"status":200,"body":"{}"}']]);

  // Up now: fetch goes through the service (smaller answers), with no new launch.
  Platform.call('fetch', { path: '/stream/livestreams/en' }, 12000, () => {});
  assert.equal(xhrs[4].url, 'http://127.0.0.1:8763/' + key + '/fetch');
  assert.equal(t.launches.length, 1);
});

test('Samsung: a past-video list waits for the service, which alone can merge it', () => {
  const t = fakeTizen();
  const { Platform, xhrs } = load({ tizen: t.tizen });
  const got = [];
  Platform.call('fetch', { path: '/api/v2/channels/xqc/videos' }, 12000, (err, text) => got.push([err, text]));
  assert.equal(xhrs.length, 0);
  serviceUp(t, xhrs);
  assert.match(xhrs[1].url, /\/fetch$/);
  xhrs[1].answer(200, '{"ok":true,"status":200,"body":"[]"}');
  assert.deepEqual(got, [[null, '{"ok":true,"status":200,"body":"[]"}']]);
});

test('Samsung: when the service cannot start, fetch asks kick.com itself and the rest report nobridge', () => {
  const t = fakeTizen({ launchFails: true });
  const { Platform, xhrs } = load({ tizen: t.tizen });
  const got = [];
  Platform.call('fetch', { path: '/stream/livestreams/en?page=1' }, 12000, (err, text) => got.push([err, text]));
  assert.equal(xhrs[0].method, 'GET');
  assert.equal(xhrs[0].url, 'https://kick.com/stream/livestreams/en?page=1');
  xhrs[0].answer(200, '{"data":[]}');
  assert.equal(got[0][0], null);
  assert.deepEqual(JSON.parse(got[0][1]), { ok: true, status: 200, body: '{"data":[]}' });

  const videos = [];
  Platform.call('fetch', { path: '/api/v2/channels/xqc/videos' }, 12000, () => videos.push(1));
  assert.equal(xhrs[1].url, 'https://kick.com/api/v2/channels/xqc/videos');   // better the old list than none

  const chat = [];
  Platform.call('chatConnection', { channelId: 1 }, 12000, err => chat.push(err));
  assert.deepEqual(chat, ['nobridge']);
  assert.equal(t.launches.length, 1);                       // no new launch inside the retry window

  const bad = [];
  Platform.call('fetch', { path: 'https://evil.example/' }, 12000, (err, text) => bad.push(JSON.parse(text)));
  assert.deepEqual(bad, [{ ok: false, error: 'bad path' }]);
});

test('Samsung: a service that went away is started again; fetch does not wait for it', () => {
  const t = fakeTizen();
  const { Platform, xhrs } = load({ tizen: t.tizen });
  serviceUp(t, xhrs);

  // fetch: straight to kick.com, and the service is started again in the background
  const list = [];
  Platform.call('fetch', { path: '/api/v1/subcategories' }, 12000, (err, text) => list.push([err, text]));
  xhrs[1].fail();                                           // the TV stopped the service
  assert.equal(xhrs[2].url, 'https://kick.com/api/v1/subcategories');
  assert.equal(t.launches.length, 2);
  xhrs[2].answer(200, '[]');
  assert.deepEqual(JSON.parse(list[0][1]), { ok: true, status: 200, body: '[]' });
  serviceUp(t, xhrs, 1);

  // other methods wait for it to come back, once
  const got = [];
  Platform.call('sevenTv', { userId: 5 }, 12000, (err, text) => got.push([err, text]));
  const ask = xhrs[xhrs.length - 1];
  ask.answer(404, '');                                      // restarted with another key
  assert.equal(t.launches.length, 3);
  serviceUp(t, xhrs, 2);
  xhrs[xhrs.length - 1].answer(200, '{"ok":true}');
  assert.deepEqual(got, [[null, '{"ok":true}']]);

  // a second failure in the same call is reported, not retried forever
  const twice = [];
  Platform.call('sevenTv', { userId: 5 }, 12000, err => twice.push(err));
  xhrs[xhrs.length - 1].fail();
  serviceUp(t, xhrs, 3);
  xhrs[xhrs.length - 1].fail();
  assert.deepEqual(twice, ['callfail']);
});

test('Samsung: a call times out and can be cancelled', () => {
  const t = fakeTizen();
  const { Platform, xhrs, timers } = load({ tizen: t.tizen });
  serviceUp(t, xhrs);
  const got = [];
  const cancel = Platform.call('status', {}, 12000, err => got.push(err));
  cancel();
  assert.equal(xhrs[1].aborted, true);
  const timeout = [];
  Platform.call('status', {}, 5000, err => timeout.push(err));
  const timer = timers.find(x => x.ms === 5000 && !x.cleared);
  timer.fn();
  assert.deepEqual(got, []);
  assert.deepEqual(timeout, ['timeout']);
});
