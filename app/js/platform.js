'use strict';
/* Which TV this is, and the few things that differ between them.

   The app is the same on LG (webOS) and Samsung (Tizen). Three things are not:
   how the page reaches its background service, a handful of remote key codes,
   and how the app quits. They all live here, behind one small object:

     Platform.name                   'webos' or 'tizen'
     Platform.keys                   the remote's key codes (core.js uses them as KEY)
     Platform.call(method, payload, timeoutMs, cb)
                                     asks the background service; cb(err, text), where
                                     text is the service's JSON answer, unparsed. Returns
                                     a function that cancels the call (no callback after
                                     it), or nothing when there is no service at all.
     Platform.exit()                 closes the app

   err is 'nobridge' (no service to ask), 'timeout' or 'callfail'.

   This file loads before every other app script and uses nothing from them. A
   desktop browser (the tests) is treated as webOS, with no service. */
var Platform = (function () {
  var SERVICE_ID = 'com.barisahmet.kicktv.service';

  var WEBOS_KEYS = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461,
                     RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
                     PLAY: 415, PAUSE: 19, PLAYPAUSE: -1, STOP: 413, REW: 412, FF: 417, N0: 48 };

  function isTizen() {
    return !!(window.tizen && window.tizen.application && window.tizen.tvinputdevice);
  }

  /* LG: the Luna bus. One bridge object per call. */
  function webosCall(method, payload, timeoutMs, cb) {
    var Bridge = window.WebOSServiceBridge || window.PalmServiceBridge;
    if (!Bridge) { cb('nobridge'); return; }
    var bridge, done = false;
    try { bridge = new Bridge(); } catch (e) { cb('nobridge'); return; }
    var timer = setTimeout(function () { if (!done) { done = true; cb('timeout'); } }, timeoutMs);
    bridge.onservicecallback = function (msg) {
      if (done) return;
      done = true; clearTimeout(timer);
      cb(null, msg);
    };
    try {
      bridge.call('luna://' + SERVICE_ID + '/' + method, JSON.stringify(payload));
    } catch (e) {
      if (!done) { done = true; clearTimeout(timer); cb('callfail'); }
    }
    return function () {
      done = true; clearTimeout(timer);
      if (bridge.cancel) { try { bridge.cancel(); } catch (e) {} }
    };
  }

  function webosExit() { try { window.close(); } catch (e) {} }

  /* Samsung. The service is a separate Tizen web service in the same package. The
     page starts it (an app control launch, which also hands it this run's secret
     key) and then talks to it over HTTP on the TV's own loopback address. The key
     is in every path, so other pages and apps on the TV cannot use the service.
     The body is sent as text/plain so the browser sends it as is, without asking
     first (a CORS preflight). */
  var TIZEN_PORT = 8763;
  var TIZEN_START_MS = 8000;     // launch plus the first answer from the service
  var TIZEN_RETRY_MS = 30000;    // after a failed start, how long before trying again

  /* The route for the 'fetch' method (Kick's API and directory). On Samsung the
     page may ask kick.com itself (measured on a Tizen 9 TV: no CORS for a packaged
     app, and Kick answers the TV's own browser), so the service is a nicety there:
     smaller answers (compactResponse) and the past-video list merge.
       'service'  always through the service
       'direct'   always the page itself (no compaction, no past-video merge)
       'auto'     the page itself until the service is up, the service once it is,
                  and the page again whenever the service fails. A past-video list
                  waits for the service, since only the service can merge it.
     The other methods need the service whatever this says. */
  var TIZEN_FETCH_ROUTE = 'auto';
  var VIDEOS_PATH = /^\/api\/v2\/channels\/[^/?#]+\/videos$/;   // see channelVideos in service.js

  function makeKey() {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789', out = '';
    var bytes = new Uint8Array(24);
    window.crypto.getRandomValues(bytes);
    for (var i = 0; i < bytes.length; i++) out += chars.charAt(bytes[i] % chars.length);
    return out;
  }

  function tizenPlatform() {
    var key = makeKey();
    var svc = { state: 'idle', waiters: [], failedAt: 0 };   // idle, starting, up, down

    function serviceAppId() {
      return tizen.application.getCurrentApplication().appInfo.packageId + '.KickService';   // see config.xml
    }
    function url(method) { return 'http://127.0.0.1:' + TIZEN_PORT + '/' + key + '/' + method; }

    // cb(err, text) once. Returns the request so it can be aborted. waitMs bounds a
    // request the service accepted but never answered.
    function post(method, payload, waitMs, cb) {
      var xhr = new XMLHttpRequest(), settled = false;
      function finish(err, text) { if (!settled) { settled = true; cb(err, text); } }
      try {
        xhr.open('POST', url(method), true);
        xhr.timeout = waitMs;
        xhr.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
        xhr.onload = function () {
          if (xhr.status === 200) finish(null, xhr.responseText);
          else finish(xhr.status === 404 ? 'nokey' : 'callfail');
        };
        xhr.onerror = xhr.ontimeout = function () { finish('down'); };
        xhr.send(JSON.stringify(payload || {}));
      } catch (e) { finish('callfail'); }
      return xhr;
    }

    function settle(ok) {
      svc.state = ok ? 'up' : 'down';
      if (!ok) svc.failedAt = Date.now();
      var list = svc.waiters; svc.waiters = [];
      for (var i = 0; i < list.length; i++) list[i](ok);
    }

    // Poll until the service answers with this run's key: it may still be starting,
    // or still be an earlier run that has not read the new key yet.
    function waitForService(deadline) {
      post('status', {}, 1500, function (err) {
        if (!err) { settle(true); return; }
        if (Date.now() > deadline) { settle(false); return; }
        setTimeout(function () { waitForService(deadline); }, 250);
      });
    }

    function ensureService(cb) {
      if (svc.state === 'up') { cb(true); return; }
      if (svc.state === 'down' && Date.now() - svc.failedAt < TIZEN_RETRY_MS) { cb(false); return; }
      svc.waiters.push(cb);
      if (svc.state === 'starting') return;
      svc.state = 'starting';
      var deadline = Date.now() + TIZEN_START_MS;
      try {
        var control = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/service', null, null, null,
          [new tizen.ApplicationControlData('key', [key])]);
        tizen.application.launchAppControl(control, serviceAppId(),
          function () { waitForService(deadline); },
          function () { settle(false); });
      } catch (e) { settle(false); }
    }

    // The page asks kick.com itself, and the answer is wrapped the way the service
    // would wrap it, so callers cannot tell the difference.
    function directFetch(payload, cb) {
      var path = payload && payload.path;
      if (typeof path !== 'string' || !/^[\x21-\x7e]+$/.test(path) ||
          (path.indexOf('/api/') !== 0 && path.indexOf('/stream/') !== 0)) {
        cb(null, JSON.stringify({ ok: false, error: 'bad path' }));
        return null;
      }
      var xhr = new XMLHttpRequest();
      try {
        xhr.open('GET', 'https://kick.com' + path, true);
        xhr.setRequestHeader('Accept', 'application/json');
        xhr.onload = function () { cb(null, JSON.stringify({ ok: true, status: xhr.status, body: xhr.responseText })); };
        xhr.onerror = function () { cb(null, JSON.stringify({ ok: false, error: 'network' })); };
        xhr.send();
      } catch (e) { cb('callfail'); }
      return xhr;
    }

    function call(method, payload, timeoutMs, cb) {
      var done = false, xhr = null, retried = false;
      var timer = setTimeout(function () { finish('timeout'); }, timeoutMs);
      function finish(err, text) {
        if (done) return;
        done = true; clearTimeout(timer);
        cb(err, text);
      }
      function direct() { xhr = directFetch(payload, finish); }
      // fallback: what to do when the service cannot answer (null: report it).
      // patient: when the service went away mid-call, wait for it to start again
      // (once) rather than fall back at once.
      function viaService(fallback, patient) {
        ensureService(function (ok) {
          if (done) return;
          if (!ok) { if (fallback) fallback(); else finish('nobridge'); return; }
          xhr = post(method, payload, timeoutMs, function (err, text) {
            if (!err) { finish(null, text); return; }
            // The service went away (the TV may stop it) or restarted with another key.
            var gone = err === 'down' || err === 'nokey';
            if (gone && svc.state === 'up') svc.state = 'idle';
            if (gone && patient && !retried) { retried = true; viaService(fallback, patient); return; }
            if (gone) ensureService(function () {});          // back for the next call
            if (fallback) fallback(); else finish(gone ? 'callfail' : err);
          });
        });
      }
      if (method !== 'fetch' || TIZEN_FETCH_ROUTE === 'service') viaService(null, true);
      else if (TIZEN_FETCH_ROUTE === 'direct') direct();
      else if (VIDEOS_PATH.test(String(payload && payload.path).split('?')[0])) viaService(direct, true);
      else if (svc.state === 'up') viaService(direct, false);
      else { direct(); ensureService(function () {}); }
      return function () {
        done = true; clearTimeout(timer);
        if (xhr) { try { xhr.abort(); } catch (e) {} }
      };
    }

    // Samsung sends colour, media, channel and number keys to an app only once it
    // asks for each by name. Back always arrives, as 10009.
    function keyCode(name, fallback) {
      try {
        var k = tizen.tvinputdevice.getKey(name);
        if (k && typeof k.code === 'number') return k.code;
      } catch (e) {}
      return fallback;
    }
    // [our name, Samsung's name, its usual code]. Channel keys have no name of ours:
    // surf.js already knows their codes (427 and 428).
    var wanted = [['RED', 'ColorF0Red', 403], ['GREEN', 'ColorF1Green', 404], ['YELLOW', 'ColorF2Yellow', 405],
                  ['BLUE', 'ColorF3Blue', 406], ['PLAY', 'MediaPlay', 415], ['PAUSE', 'MediaPause', 19],
                  ['PLAYPAUSE', 'MediaPlayPause', 10252], ['STOP', 'MediaStop', 413], ['REW', 'MediaRewind', 412],
                  ['FF', 'MediaFastForward', 417], ['N0', '0', 48], [null, 'ChannelUp'], [null, 'ChannelDown']];
    var keys = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 10009 };
    for (var i = 0; i < wanted.length; i++) {
      // a remote without the key throws; the rest still get registered
      try { tizen.tvinputdevice.registerKey(wanted[i][1]); } catch (e) {}
      if (wanted[i][0]) keys[wanted[i][0]] = keyCode(wanted[i][1], wanted[i][2]);
    }

    // Start the service right away: the first page of channels does not wait for it
    // (see TIZEN_FETCH_ROUTE), but 7TV, past videos and the phone page do.
    ensureService(function () {});

    return {
      name: 'tizen',
      keys: keys,
      call: call,
      exit: function () {
        try { tizen.application.getCurrentApplication().exit(); } catch (e) { webosExit(); }
      }
    };
  }

  if (isTizen()) return tizenPlatform();
  return { name: 'webos', keys: WEBOS_KEYS, call: webosCall, exit: webosExit };
})();
