'use strict';
/* Kick TV's background service on Samsung (Tizen) TVs.

   On LG the app calls the service's methods over the Luna bus. Samsung has no such
   bus, so this Tizen web service serves the very same methods (service.js, copied
   next to this file when the package is built; see platforms/tizen/build.sh) as
   JSON over HTTP on the TV's own loopback address:

     POST http://127.0.0.1:8763/<key>/<method>    body: the payload, as JSON text
     -> 200 and the method's answer, exactly what Luna would hand the app

   <key> is a secret the app makes each time it starts and hands over when it
   launches this service (an app control with data key=...; see platform.js). Any
   other path gets a 404, so web pages and other apps on the TV cannot use it.

   Kept in the same old-Node style as service.js: which Node the TV's web service
   runtime has is unknown. */
process.env.KICKTV_HOST = 'tizen';     // tells service.js not to look for Luna
var http = require('http');
var core = require('./service.js');

var PORT = 8763;
var MAX_BODY = 16 * 1024 * 1024;       // shareStart carries the whole backup as text
var KEY_RE = /^[A-Za-z0-9]{16,64}$/;
var key = '';
var server = null;

// The app control this service was (re)launched with carries the app's current key.
function readKey() {
  try {
    var requested = tizen.application.getCurrentApplication().getRequestedAppControl();
    var data = (requested && requested.appControl && requested.appControl.data) || [];
    for (var i = 0; i < data.length; i++) {
      var v = data[i] && data[i].key === 'key' && data[i].value && data[i].value[0];
      if (typeof v === 'string' && KEY_RE.test(v)) key = v;
    }
  } catch (e) {}
}

function handleRequest(req, res) {
  var headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
                  'Access-Control-Allow-Origin': '*' };
  function send(code, obj) { res.writeHead(code, headers); res.end(JSON.stringify(obj)); }
  var parts = String(req.url || '').split('?')[0].split('/');      // ['', key, method]
  var method = parts[2] || '';
  if (!key || parts.length !== 3 || parts[1] !== key ||
      !Object.prototype.hasOwnProperty.call(core.handlers, method)) {
    send(404, { ok: false, error: 'not found' }); return;
  }
  if (req.method !== 'POST') { send(405, { ok: false, error: 'POST only' }); return; }
  var size = 0, chunks = [], over = false;
  req.on('data', function (c) {
    if (over) return;
    size += c.length;
    if (size > MAX_BODY) { over = true; chunks = []; return; }
    chunks.push(c);
  });
  req.on('end', function () {
    if (over) { send(413, { ok: false, error: 'too large' }); return; }
    var text = Buffer.concat(chunks).toString('utf8'), payload = {};
    if (text) {
      try { payload = JSON.parse(text); } catch (e) { send(400, { ok: false, error: 'not JSON' }); return; }
    }
    // Luna takes one answer per call; so does this.
    var answered = false;
    function respond(obj) { if (!answered) { answered = true; send(200, obj); } }
    try {
      core.handlers[method]({ payload: payload, respond: respond });
    } catch (e) {
      if (!answered) { answered = true; send(500, { ok: false, error: String(e && e.message || e) }); }
    }
  });
}

function start() {
  if (server) return;
  var s = http.createServer(handleRequest);
  s.on('error', function () { if (server === s) server = null; });   // the next launch tries again
  server = s;
  s.listen(PORT, '127.0.0.1');
}

module.exports.onStart = function () { readKey(); start(); };
// Every later launch from the app lands here, with that run's key.
module.exports.onRequest = function () { readKey(); start(); };
module.exports.onExit = function () {
  try { core.handlers.shareStop({ payload: {}, respond: function () {} }); } catch (e) {}
  if (server) { try { server.close(); } catch (e) {} server = null; }
};
module.exports.handleRequest = handleRequest;   // for the tests
