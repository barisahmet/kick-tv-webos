/*
  Background service for Kick TV. It runs outside the web view and fetches
  Kick's data on the app's behalf.

  There are two reasons the app needs this. First, a page running on the TV
  cannot call kick.com directly because of browser security rules, and Kick does
  not send the headers that would allow it. Second, and this is the tricky part,
  Kick sits behind Cloudflare, which looks at the shape of the TLS handshake and
  blocks anything that does not look like a real browser. Plain Node.js gets
  turned away with a 403 here. The trick is to send the same cipher list and
  curves that Chrome sends, which is what the constants below do. Tested on a
  webOS 22 TV: the default handshake gets a 403, the Chrome style handshake gets
  a 200. Please leave the ciphers and ecdhCurve settings in place. TVs that lack
  one of the curves get the nearest list they do support (see CURVE_CHOICES).

  The same file runs on Samsung (Tizen) TVs. Nothing here depends on the TV
  except how the app reaches the methods: on LG over the Luna bus (registered at
  the end of this file), on Samsung through platforms/tizen/service/index.js,
  which serves the same methods over HTTP on the TV's loopback address.
*/
var https = require('https');

// Every method the app can call, by name: handler({ payload, respond }).
var handlers = {};
var service = { register: function (name, fn) { handlers[name] = fn; } };

var UA = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 ' +
         '(KHTML, like Gecko) Chrome/87.0.4280.88 Safari/537.36';

// The cipher order and curves a recent Chrome offers. This is what gets us past
// Cloudflare. Changing the order can bring the 403 back.
var CHROME_CIPHERS = [
  'TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305',
  'AES128-GCM-SHA256', 'AES256-GCM-SHA384'
].join(':');
var CHROME_CURVES = 'X25519:prime256v1:secp384r1';
// Older TVs cannot offer all of them. OpenSSL 1.0.2 (webOS 5 and 6) has no X25519
// and refuses any list that names it, which used to fail every request before a
// byte was sent. So take the first list this TV's TLS library accepts, closest to
// Chrome first; the last entry is for a Node old enough to take one name only.
// If none can be checked, say nothing and let Node use its own default.
var CURVE_CHOICES = [CHROME_CURVES, 'prime256v1:secp384r1', 'prime256v1'];
function usableCurves() {
  for (var i = 0; i < CURVE_CHOICES.length; i++) {
    try {
      require('tls').createSecureContext({ ecdhCurve: CURVE_CHOICES[i] });
      return CURVE_CHOICES[i];
    } catch (e) {}
  }
  return null;
}
var TLS_CURVES = usableCurves();

// Reuse connections: without keep-alive every request pays a full TLS
// handshake (~0.5s), which made paginated browsing crawl.
var KEEPALIVE_AGENT = new https.Agent({ keepAlive: true, maxSockets: 6 });

var BROWSER_HEADERS = {
  'User-Agent': UA,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://kick.com/'
};

// The app gives up on a call after 12s, so answering later only ties up one of
// the six keep-alive sockets for nothing. The socket timeout below is idle time
// only; a response that trickles in a byte at a time would never trip it.
var REQUEST_DEADLINE_MS = 11000;
// Kick's largest real payloads are a few hundred KB. Anything far past that is
// not something the app can use, and buffering it would starve the TV of memory.
var MAX_BODY_BYTES = 8 * 1024 * 1024;

// host is for the one request that is not Kick's (see sevenTv below).
function kickGet(path, cb, postBody, host, operation) {
  var remaining = operation ? operation.until - Date.now() : REQUEST_DEADLINE_MS;
  if (operation && operation.finished) return;
  if (remaining <= 0) { cb('timeout'); return; }
  // One answer per request, whatever happens. The request and the response are
  // separate event sources and an abort can fire both, so without this guard a
  // single fetch could respond twice on the same Luna message.
  var settled = false, req = null, deadline = null;
  function finish(err, status, body) {
    if (settled) return;
    settled = true;
    if (deadline) clearTimeout(deadline);
    if (!operation || !operation.finished) cb(err, status, body);
  }
  function giveUp(reason) {
    if (settled) return;
    finish(reason);
    if (req) { try { req.abort(); } catch (e) {} }
  }
  try {
    var headers = BROWSER_HEADERS;
    if (postBody) {
      headers = {};
      Object.keys(BROWSER_HEADERS).forEach(function (key) { headers[key] = BROWSER_HEADERS[key]; });
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(postBody, 'utf8');
      headers['x-app-platform'] = 'web';
    }
    var options = {
      host: host || (postBody ? 'web.kick.com' : 'kick.com'),
      path: path,
      headers: headers,
      ciphers: CHROME_CIPHERS,
      agent: KEEPALIVE_AGENT
    };
    if (TLS_CURVES) options.ecdhCurve = TLS_CURVES;
    if (postBody) { options.method = 'POST'; req = https.request(options, onResponse); }
    else req = https.get(options, onResponse);
  } catch (e) {
    // https.get throws synchronously on some bad paths; that must still answer.
    finish(String(e && e.message || e));
    return;
  }
  if (operation) operation.abort.push(function () { giveUp('cancelled'); });
  deadline = setTimeout(function () { giveUp('timeout'); }, remaining);
  function onResponse(res) {
    res.setEncoding('utf8');   // decode across chunk boundaries so a split emoji cannot corrupt the JSON
    var body = '', bytes = 0;
    var expected = parseInt(res.headers['content-length'], 10);
    if (expected > MAX_BODY_BYTES) { giveUp('too large'); return; }
    res.on('data', function (d) {
      if (settled) return;
      bytes += Buffer.byteLength(d, 'utf8');
      if (bytes > MAX_BODY_BYTES) { giveUp('too large'); return; }
      body += d;
    });
    // The timeout below is a socket inactivity timeout, so it can abort a response
    // that is already half-read. This Node build still emits 'end' after 'aborted',
    // which would otherwise hand the app a truncated body under a 200. Catch the
    // cut here, and check the length for the same reason. Newer Node emits 'error'
    // on the response instead — unhandled, that would take the whole service down.
    res.on('aborted', function () { finish('response aborted'); });
    res.on('error', function (e) { finish('response ' + String(e && e.message || e)); });
    res.on('end', function () {
      if (!isNaN(expected) && Buffer.byteLength(body, 'utf8') < expected) {
        finish('truncated response');
        return;
      }
      finish(null, res.statusCode, body);
    });
  }
  req.on('error', function (e) { finish(String(e && e.message || e)); });
  req.setTimeout(Math.min(remaining, 10000), function () { giveUp('aborted'); });
  if (postBody) req.end(postBody);
}

// All lookups for one catalogue or playlist share the same budget, including
// time already spent starting the service on a cold TV. Cancellation also
// releases in-flight sockets when the last UIWork listener leaves.
var activeOperations = Object.create(null);
function beginOperation(message) {
  var payload = message.payload || {}, id = payload.operationId;
  var until = Date.now() + REQUEST_DEADLINE_MS;
  if (typeof payload.deadline === 'number') until = Math.min(until, payload.deadline);
  var op = { until: until, abort: [], finished: false };
  if (typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id)) activeOperations[id] = op;
  op.respond = function (answer) {
    if (op.finished) return;
    op.finished = true;
    if (typeof id === 'string' && activeOperations[id] === op) delete activeOperations[id];
    op.abort.forEach(function (stop) { stop(); });
    message.respond(answer);
  };
  return op;
}
service.register('cancelOperation', function (message) {
  var id = message.payload && message.payload.operationId;
  var op = typeof id === 'string' && activeOperations[id];
  if (op) op.respond({ ok: false, error: 'cancelled' });
  message.respond({ ok: true });
});

// Projection is opt-in and limited to endpoints whose payloads the app consumes.
// Keep absent properties absent, nulls null, and wrapper/array shapes unchanged.
// Image descriptors stay intact: their srcset/responsive variants matter on TV.
function selectFields(value, fields, nested) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  var out = {}, i, key;
  for (i = 0; i < fields.length; i++) {
    key = fields[i];
    if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = value[key];
  }
  for (key in nested) if (Object.prototype.hasOwnProperty.call(nested, key) && Object.prototype.hasOwnProperty.call(value, key)) {
    out[key] = nested[key](value[key]);
  }
  return out;
}
function mapItems(value, project) { return Array.isArray(value) ? value.map(project) : value; }
function projectUser(value) { return selectFields(value, ['id', 'username', 'profile_pic'], {}); }
function projectCategory(value) {
  return selectFields(value, ['id', 'name', 'slug', 'banner', 'viewers', 'viewer_count', 'livestreams_count'], {});
}
function projectCategories(value) { return mapItems(value, projectCategory); }
function projectStream(value) {
  return selectFields(value, ['id', 'slug', 'is_live', 'viewer_count', 'language', 'session_title', 'created_at', 'thumbnail'], {
    categories: projectCategories,
    channel: function (channel) { return selectFields(channel, ['id', 'slug'], { user: projectUser }); }
  });
}
function projectChannel(value) {
  return selectFields(value, ['id', 'slug', 'playback_url', 'followers_count', 'followersCount', 'isLive', 'is_live'], {
    user: projectUser,
    livestream: projectStream,
    chatroom: function (room) { return selectFields(room, ['id'], {}); }
  });
}
function projectVod(value) {
  return selectFields(value, ['id', 'uuid', 'vod_id', 'source', 'duration', 'created_at', 'session_title', 'is_live', 'views', 'thumbnail'], {
    categories: projectCategories,
    // Nested ids anchor resume progress; thumb.src is the fallback poster.
    video: function (video) { return selectFields(video, ['id', 'uuid', 'thumb'], {}); }
  });
}
function projectEnvelope(value, field, project) {
  if (Array.isArray(value)) return mapItems(value, project);
  if (!value || typeof value !== 'object') return value;
  var out = {}, key;
  // Preserve pagination metadata and unfamiliar wrappers rather than invent a
  // different response contract when Kick adds fields around a known list.
  for (key in value) if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = value[key];
  if (Object.prototype.hasOwnProperty.call(value, field)) out[field] = mapItems(value[field], project);
  return out;
}
function compactResponse(path, body) {
  var endpoint = path.split('?')[0], project = null;
  if (/^\/api\/v2\/channels\/[^/]+\/videos$/.test(endpoint)) {
    project = function (value) { return projectEnvelope(value, 'data', projectVod); };
  } else if (/^\/api\/v[12]\/channels\/[^/]+$/.test(endpoint)) project = projectChannel;
  else if (/^\/stream\/livestreams\/[^/]+$/.test(endpoint)) {
    project = function (value) { return projectEnvelope(value, 'data', projectStream); };
  } else if (endpoint === '/api/v1/subcategories') {
    project = function (value) { return projectEnvelope(value, 'data', projectCategory); };
  } else if (endpoint === '/api/search') {
    project = function (value) {
      return projectEnvelope(projectEnvelope(value, 'channels', projectChannel), 'categories', projectCategory);
    };
  }
  if (!project) return body;
  try { return JSON.stringify(project(JSON.parse(body))); } catch (e) { return body; }
}

/* Past videos. On 2026-12-01 Kick stopped filling in `source` on the old
   /api/v2/channels/<slug>/videos list (every record came back with ""), and its
   own site moved to two new calls on web.kick.com: a list by channel id with new
   video ids, and a per-video POST that hands out a playlist URL valid for an hour.
   The app still asks for the old path. The service answers it in the old shape,
   built from the new list, so every caller keeps working. Each record gets
   `vod_id` (the new id, resolved to a playlist by `vodPlayback` at play time).
   When the old list still has the same recording, its ids, start time and view
   count are kept. Resume points and watched marks are keyed by those ids, so
   this keeps them. */
var VIDEOS_PATH = /^\/api\/v2\/channels\/([^/?#]+)\/videos$/;
var channelIds = Object.create(null), channelIdOrder = [];
function cacheChannelId(slug, id) {
  if (!validChannelId(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(slug)) return;
  var at = channelIdOrder.indexOf(slug);
  if (at !== -1) channelIdOrder.splice(at, 1);
  channelIdOrder.push(slug);
  channelIds[slug] = { id: id, at: Date.now() };
  if (channelIdOrder.length > 256) delete channelIds[channelIdOrder.shift()];
}
var VOD_MATCH_MS = 120000;       // the two lists' start times differ by a few seconds
function kickTimeOf(iso) {
  var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(iso || '');
  return m ? m[1] + ' ' + m[2] : '';
}
function kickTimeMs(str) {
  var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(str || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
}
function httpUrl(value) { return typeof value === 'string' && /^https?:\/\//i.test(value.trim()); }
function parseJson(body) { try { return JSON.parse(body); } catch (e) { return null; } }
// One record of the new list, in the old list's shape. `legacy` is the same
// recording from the old list, or null.
function legacyVodOf(item, legacy) {
  var startMs = kickTimeMs(item.start_time);
  var out = {
    id: legacy && legacy.id != null ? legacy.id : item.id,
    session_title: typeof item.title === 'string' ? item.title : (legacy && legacy.session_title) || '',
    // The new list counts seconds; the old one, and the app, milliseconds.
    duration: typeof item.duration === 'number' ? item.duration * 1000 : (legacy && legacy.duration) || 0,
    created_at: (legacy && legacy.created_at) || kickTimeOf(item.start_time),
    is_live: !!item.is_live,
    views: (legacy && legacy.views) || 0,
    source: legacy && httpUrl(legacy.source) ? legacy.source.trim() : '',
    categories: item.category ? [item.category] : (legacy && legacy.categories) || []
  };
  if (legacy && legacy.uuid != null) out.uuid = legacy.uuid;
  if (legacy && legacy.video) out.video = legacy.video;
  var thumb = item.thumbnail;
  if (thumb && thumb.src) out.thumbnail = { src: thumb.src, srcset: thumb.srcSet || thumb.srcset || '' };
  else if (legacy && legacy.thumbnail) out.thumbnail = legacy.thumbnail;
  // Anything but a public recording (subscriber-only and the like) cannot be
  // opened by this signed-out app; leaving vod_id out keeps it off the grid.
  if (typeof item.id === 'string' && (!item.status || item.status === 'public')) out.vod_id = item.id;
  out._startMs = startMs;
  return out;
}
function mergeVideoLists(items, legacyList) {
  var used = [], out = [], i, j;
  for (i = 0; i < items.length; i++) {
    var item = items[i];
    if (!item || typeof item !== 'object') continue;
    var startMs = kickTimeMs(item.start_time), best = -1, bestGap = VOD_MATCH_MS + 1;
    for (j = 0; startMs && j < legacyList.length; j++) {
      var gap = Math.abs(kickTimeMs(legacyList[j] && legacyList[j].created_at) - startMs);
      if (!used[j] && gap < bestGap) { best = j; bestGap = gap; }
    }
    if (best !== -1) used[best] = true;
    out.push(legacyVodOf(item, best === -1 ? null : legacyList[best]));
  }
  // An old record that still carries a playable source stays, in case Kick fills
  // the field in again. The rest are recordings the new list no longer offers.
  for (j = 0; j < legacyList.length; j++) {
    var old = legacyList[j];
    if (!used[j] && old && httpUrl(old.source)) {
      old._startMs = kickTimeMs(old.created_at);
      out.push(old);
    }
  }
  out.sort(function (a, b) { return (b._startMs || 0) - (a._startMs || 0); });   // newest first, as before
  for (i = 0; i < out.length; i++) delete out[i]._startMs;
  return out;
}
// A malformed time can prevent a legacy/current identity match. Date.UTC
// normalizes impossible dates, so verify the components round-trip too.
function validRecordingTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]00:00)?$/.test(value)) return false;
  var ms = kickTimeMs(value);
  return ms > 0 && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19).replace(' ', 'T');
}
function validLegacyIdentity(v) {
  var video = v.video;
  if (video != null && (typeof video !== 'object' || Array.isArray(video))) return false;
  var ids = [v.id, v.uuid, video && video.id, video && video.uuid], seen = false;
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i];
    if (id == null) continue;
    if (!validChannelId(id) && !(typeof id === 'string' && /^[0-9a-zA-Z_-]{1,128}$/.test(id))) return false;
    seen = true;
  }
  return seen;
}
function matchesChannel(slug, value) {
  return typeof value === 'string' && value.toLowerCase() === slug.toLowerCase();
}
function validRecordChannel(v, slug, id) {
  if (v.channel_id != null && (!validChannelId(v.channel_id) || (id && v.channel_id !== id))) return false;
  if (v.channel && v.channel.slug != null && !matchesChannel(slug, v.channel.slug)) return false;
  if (v.channel && v.channel.id != null && (!validChannelId(v.channel.id) ||
      (id && v.channel.id !== id) || (v.channel_id && v.channel.id !== v.channel_id))) return false;
  return true;
}
function channelVideos(path, slug, respond, operation) {
  var legacy = null, legacyStatus = 0, legacyBody = '', legacyErr = null, latest = null, waiting = 2;
  var legacyValid = false, latestValid = false;
  var saved = channelIds[slug], known = saved && Date.now() - saved.at < 300000 && saved.id;
  var effectiveId = known;
  function done() {
    if (--waiting) return;
    // The slug lookup can finish after the legacy list. Check every identity
    // against the ID actually used for the modern request before matching times.
    if (legacy && !effectiveId) {
      // Without an authoritative ID, a mixed reply has no safe winner.
      var firstId = null;
      var mixed = legacy.some(function (record) {
        var id = record.channel_id || (record.channel && record.channel.id);
        if (!id) return false;
        if (!firstId) firstId = id;
        return id !== firstId;
      });
      if (mixed) { legacy = []; legacyBody = '[]'; legacyValid = false; }
    }
    if (legacy && effectiveId) {
      var matching = legacy.filter(function (v) { return validRecordChannel(v, slug, effectiveId); });
      if (matching.length !== legacy.length) {
        legacyValid = false; legacy = matching; legacyBody = JSON.stringify(legacy);
        // A recycled slug needs fresh confirmation on the next request.
        if (known && channelIds[slug] === saved) delete channelIds[slug];
      }
    }
    if (latest) {
      respond(null, 200, JSON.stringify(mergeVideoLists(latest, legacy || [])), legacyValid && latestValid);
      return;
    }
    // Preserve the old endpoint's payload shape, even on partial success.
    // Missing records in this answer are never evidence of deletion.
    if (legacyErr) respond(legacyErr); else respond(null, legacyStatus, legacyBody, false);
  }
  function fetchLatest(id) {
    effectiveId = id;
    kickGet('/api/v1/channels/' + id + '/videos', function (err, status, body) {
      var data = !err && status === 200 ? parseJson(body) : null;
      if (data && Array.isArray(data.data)) {
        latest = data.data.filter(function (v) {
          return v && typeof v.id === 'string' && /^[0-9A-Za-z-]{8,64}$/.test(v.id) &&
            validRecordingTime(v.start_time) && validRecordChannel(v, slug, id);
        });
        latestValid = latest.length === data.data.length;
      }
      done();
    }, null, 'web.kick.com', operation);
  }
  function lookUpId() {
    var fromList = legacy && legacy[0] && legacy[0].channel_id;
    if (validChannelId(fromList)) { cacheChannelId(slug, fromList); fetchLatest(fromList); return; }
    if (legacyStatus === 404) { done(); return; }
    kickGet('/api/v2/channels/' + slug, function (err, status, body) {
      var channel = !err && status === 200 ? parseJson(body) : null;
      if (channel && validChannelId(channel.id) && matchesChannel(slug, channel.slug)) {
        cacheChannelId(slug, channel.id);
        fetchLatest(channel.id);
      } else done();
    }, null, null, operation);
  }
  kickGet(path, function (err, status, body) {
    legacyErr = err; legacyStatus = status; legacyBody = body;
    var data = !err && status === 200 ? parseJson(body) : null;
    if (Array.isArray(data)) {
      legacy = data.filter(function (v) {
        return v && validLegacyIdentity(v) && validRecordingTime(v.created_at) && validRecordChannel(v, slug, null);
      });
      legacyValid = legacy.length === data.length;
      if (!legacyValid) legacyBody = JSON.stringify(legacy);
    }
    if (!known) lookUpId();
    done();
  }, null, null, operation);
  if (known) fetchLatest(known);
}
function validChannelId(id) { return typeof id === 'number' && id > 0 && Math.floor(id) === id && id <= 9007199254740991; }

// The app calls this over the Luna bus with a kick.com path, either a channel
// lookup (/api/v2/channels/name) or the live directory (/stream/livestreams/...).
service.register('fetch', function (message) {
  var path = message.payload && message.payload.path;
  // Printable ASCII only: the app always encodes its paths, and a raw space or
  // non-ASCII character makes https.get throw instead of sending anything.
  if (typeof path !== 'string' || !/^[\x21-\x7e]+$/.test(path) ||
      (path.indexOf('/api/') !== 0 && path.indexOf('/stream/') !== 0)) {
    message.respond({ ok: false, error: 'bad path' });
    return;
  }
  var videos = VIDEOS_PATH.exec(path);
  var channel = /^\/api\/v2\/channels\/([A-Za-z0-9_-]+)$/.exec(path);
  var operation = videos ? beginOperation(message) : null;
  function reply(err, status, body, complete) {
    if (channel && !err && status === 200) {
      var data = parseJson(body);
      if (data && matchesChannel(channel[1], data.slug)) {
        cacheChannelId(channel[1], data.id);
      }
    }
    var result = err ? { ok: false, error: err } : { ok: true, status: status,
      body: message.payload.compact === true && status === 200 ? compactResponse(path, body) : body };
    if (operation) { result.catalogueComplete = complete === true; operation.respond(result); }
    else message.respond(result);
  }
  if (videos) channelVideos(path, videos[1], reply, operation);
  else kickGet(path, reply);
});

/* A past video's playlist, fetched fresh for each start and reconnect: the URL
   Kick hands out stops working after an hour. Kick wants the same request body
   its own player sends (a bare body gets a 400). The top playlist lives on
   web.kick.com, which does not allow other sites to read it from a web page, so
   it is fetched here and sent back as text. The quality playlists and video
   segments it points to are on CDNs that allow any site. */
var VOD_DEVICE_ID = randomUuid();
function randomUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    var n = Math.floor(Math.random() * 16);
    return (c === 'x' ? n : (n & 3) | 8).toString(16);
  });
}
function vodPlaybackBody(id, slug) {
  return JSON.stringify({
    video_player: {
      player: { player_name: 'web', player_version: 'web_5d072d3d', player_software: 'IVS Player', player_software_version: '1.56.2' },
      mux_sdk: { sdk_available: false }, pal_sdk: { sdk_available: false }, datazoom_sdk: { sdk_available: false },
      google_ads_sdk: { sdk_available: false }, ima_sdk: { sdk_available: false }
    },
    video_session: { page_type: 'video', player_remote_played: false, enable_sampling: false,
      url_path: (slug ? slug + '/videos/' : 'videos/') + id, autoplay_behaviour: 'click', play_muted: false, viewer_connection_type: '' },
    user_session: { session_id: randomUuid(), player_device_id: VOD_DEVICE_ID, browser_lang: 'en', non_personalised_ads: false, gdpr: 0 }
  });
}
// Every URI in a playlist made absolute, so it still resolves once the app
// loads the text from somewhere other than its original address.
function absolutePlaylist(text, base) {
  var origin = /^(https?:\/\/[^/]+)/i.exec(base)[1], dir = base.split('?')[0].replace(/[^/]*$/, '');
  function abs(uri) { return /^[a-z][a-z0-9+.-]*:/i.test(uri) ? uri : uri.charAt(0) === '/' ? origin + uri : dir + uri; }
  return text.split(/\r?\n/).map(function (line) {
    var t = line.trim();
    if (!t) return line;
    if (t.charAt(0) !== '#') return abs(t);
    return line.replace(/URI="([^"]*)"/g, function (m, uri) { return 'URI="' + abs(uri) + '"'; });
  }).join('\n');
}
service.register('vodPlayback', function (message) {
  var id = message.payload && message.payload.id, slug = message.payload && message.payload.slug;
  if (typeof id !== 'string' || !/^[0-9A-Za-z-]{8,64}$/.test(id)) { message.respond({ ok: false, error: 'bad video id' }); return; }
  if (typeof slug !== 'string' || !/^[0-9A-Za-z_-]{1,64}$/.test(slug)) slug = '';
  var operation = beginOperation(message);
  kickGet('/api/v1/stream/' + id + '/playback', function (err, status, body) {
    if (err || status !== 200) { operation.respond({ ok: !err, status: status, error: err || undefined, body: body }); return; }
    var data = parseJson(body), url = data && data.playback_url && data.playback_url.vod;
    if (!httpUrl(url)) { operation.respond({ ok: true, status: 404, body: body }); return; }
    url = url.trim();
    var m = /^https:\/\/([a-z0-9.-]+\.kick\.com)(\/[\x21-\x7e]*)$/i.exec(url);
    // Anywhere but Kick: no TLS disguise needed, so let the player load it itself.
    if (!m) { operation.respond({ ok: true, status: 200, body: JSON.stringify({ url: url }) }); return; }
    kickGet(m[2], function (err2, status2, text) {
      if (err2 || status2 !== 200 || !/^\s*#EXTM3U/.test(text || '')) {
        operation.respond({ ok: !err2, status: err2 ? undefined : (status2 === 200 ? 502 : status2), error: err2 || undefined });
        return;
      }
      operation.respond({ ok: true, status: 200, body: JSON.stringify({ url: url, manifest: absolutePlaylist(text, url) }) });
    }, null, m[1], operation);
  }, vodPlaybackBody(id, slug), null, operation);
});

// Kick rotates chat credentials independently of app releases. Ask for the
// current channel's public descriptor on each connection, including retries.
var CHAT_CLIENT_ID = randomUuid();
service.register('chatConnection', function (message) {
  var id = message.payload && message.payload.channelId;
  if (typeof id !== 'number' || !isFinite(id) || id <= 0 || Math.floor(id) !== id || id > 9007199254740991) {
    message.respond({ ok: false, error: 'bad channel id' }); return;
  }
  var body = JSON.stringify({ client: { id: CHAT_CLIENT_ID, type: 'web' },
    capabilities: { accepted_providers: [{ provider: 'pusher' }] } });
  kickGet('/api/v1/realtime/channels/' + id + '/chat/connection', function (err, status, response) {
    if (err) message.respond({ ok: false, error: err });
    else message.respond({ ok: true, status: status, body: response });
  }, body);
});

/* 7TV is the third-party emote set many Kick chats use; Kick sends those emotes as
   plain words and the viewer's side draws them. A big channel's set is over 2 MB of
   JSON, nearly all of it things the app never reads, so it is parsed here, off the
   TV's UI thread, and only [name, id] pairs go back. Ids end up in an image URL,
   so anything that is not a plain id is dropped. */
var SEVENTV_HOST = '7tv.io';
var SEVENTV_MAX_EMOTES = 3000;
function sevenTvPairs(body, global) {
  var data = JSON.parse(body);
  var set = global ? data : (data && data.emote_set);
  var list = (set && Array.isArray(set.emotes)) ? set.emotes : [];
  var out = [];
  for (var i = 0; i < list.length && out.length < SEVENTV_MAX_EMOTES; i++) {
    var e = list[i];
    if (!e || typeof e.name !== 'string' || typeof e.id !== 'string') continue;
    if (!/^\S{1,100}$/.test(e.name) || !/^[0-9A-Za-z]{10,40}$/.test(e.id)) continue;
    out.push([e.name, e.id]);
  }
  return out;
}
// payload: { userId } (the channel owner's Kick user id) or { global: true }
service.register('sevenTv', function (message) {
  var p = message.payload || {}, id = p.userId, global = p.global === true;
  if (!global && (typeof id !== 'number' || !isFinite(id) || id <= 0 || Math.floor(id) !== id || id > 9007199254740991)) {
    message.respond({ ok: false, error: 'bad user id' }); return;
  }
  kickGet(global ? '/v3/emote-sets/global' : '/v3/users/kick/' + id, function (err, status, body) {
    if (err) { message.respond({ ok: false, error: err }); return; }
    if (status !== 200) { message.respond({ ok: true, status: status, body: '' }); return; }
    var pairs;
    try { pairs = sevenTvPairs(body, global); } catch (e) { message.respond({ ok: false, error: 'parse' }); return; }
    message.respond({ ok: true, status: 200, body: JSON.stringify({ emotes: pairs }) });
  }, null, SEVENTV_HOST);
});

// A small health check, handy when poking at the service by hand. Not called
// "info": webos-service answers that name itself, so a method registered under it
// is never reached on a TV.
service.register('status', function (message) {
  message.respond({
    ok: true,
    node: process.version,
    openssl: process.versions.openssl,
    curves: TLS_CURVES || 'default',
    platform: process.platform + '/' + process.arch
  });
});

/* Backup and restore from a phone. The TV has no files and a poor keyboard, so
   while the app's Backup popup is open this serves a small page on the home
   network (the TV shows its address as a QR code). The phone can search Kick
   and pick channels to add, download the app's saved data, or send a backup file
   back. The app polls for what arrives and asks on the TV before applying anything.
   The secret token in the path keeps other devices on the network out, and the
   server shuts itself down once the app stops polling. */
var http = require('http');
var os = require('os');

var SHARE_PORT = 8764;
var SHARE_IDLE_MS = 20000;              // the app polls every 2s while the popup is open
var SHARE_MAX_UPLOAD = 2 * 1024 * 1024;
var SHARE_MAX_SEARCHES = 4;             // Kick searches in flight for the phone page, all phones together
var SHARE_MAX_RESULTS = 20;
var SLUG_RE = /^[a-z0-9_-]{1,40}$/;
// tv: what the app last said it is doing with what the phone sent ('idle', 'asking'
// on screen, or 'adding'), so the phone page can say what happened to it.
var TV_STATES = { idle: true, asking: true, adding: true };
var share = { server: null, port: 0, token: '', backup: '', names: [], slugs: [], tv: 'idle', inbox: null,
              lastPoll: 0, visits: 0, idleTimer: null };
var shareSearches = 0;

function lanAddresses() {
  var out = [], ifs = os.networkInterfaces();
  Object.keys(ifs).forEach(function (name) {
    (ifs[name] || []).forEach(function (a) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
    });
  });
  // Private home ranges first; anything else (link-local and so on) is a last resort.
  function rank(ip) { return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) ? 0 : 1; }
  return out.sort(function (a, b) { return rank(a) - rank(b); });
}

function stopShare() {
  if (share.idleTimer) { clearInterval(share.idleTimer); share.idleTimer = null; }
  if (share.server) { try { share.server.close(); } catch (e) {} share.server = null; }
  share.port = 0; share.inbox = null; share.backup = ''; share.names = []; share.slugs = []; share.tv = 'idle'; share.visits = 0;
}

function queryParam(url, name) {
  var parts = (String(url || '').split('?')[1] || '').split('&');
  for (var i = 0; i < parts.length; i++) {
    var eq = parts[i].indexOf('=');
    if (eq === -1 || parts[i].slice(0, eq) !== name) continue;
    try { return decodeURIComponent(parts[i].slice(eq + 1).replace(/\+/g, ' ')); } catch (e) { return null; }
  }
  return null;
}
// Kick's search answer, cut down to what a result row on the phone shows. A slug the
// TV could not add is left out, and a picture has to be a plain https address.
function searchChannels(body) {
  var data = JSON.parse(body), out = [];
  var list = (data && Array.isArray(data.channels)) ? data.channels : [];
  for (var i = 0; i < list.length && out.length < SHARE_MAX_RESULTS; i++) {
    var c = list[i];
    if (!c || typeof c.slug !== 'string' || !SLUG_RE.test(c.slug)) continue;
    var user = c.user || {}, pic = user.profilePic || user.profile_pic;
    out.push({ slug: c.slug,
      name: typeof user.username === 'string' && user.username ? user.username : c.slug,
      pic: typeof pic === 'string' && /^https:\/\//.test(pic) ? pic : '',
      live: !!(c.isLive || c.is_live),
      followers: Number(c.followersCount || c.followers_count) || 0 });
  }
  return out;
}
// A page cannot ask Kick itself (Kick does not send the headers a browser needs
// for that), so the phone's search box goes through here.
function shareSearch(req, json) {
  var q = queryParam(req.url, 'q');
  q = q === null ? '' : q.replace(/\s+/g, ' ').trim();
  if (q.length < 2 || q.length > 40) { json(400, { ok: false, error: 'bad query' }); return; }
  if (shareSearches >= SHARE_MAX_SEARCHES) { json(429, { ok: false, error: 'busy' }); return; }
  shareSearches++;
  kickGet('/api/search?searched_word=' + encodeURIComponent(q), function (err, status, body) {
    shareSearches--;
    if (err) { json(502, { ok: false, error: String(err) }); return; }
    if (status !== 200) { json(502, { ok: false, error: 'kick ' + status }); return; }
    var channels;
    try { channels = searchChannels(body); } catch (e) { json(502, { ok: false, error: 'parse' }); return; }
    json(200, { ok: true, channels: channels });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

var SHARE_PAGE_CSS = [
  '*{box-sizing:border-box}[hidden]{display:none!important}',
  'body{font:16px/1.45 -apple-system,system-ui,sans-serif;background:#0b0e0f;color:#e7e9ea;margin:0 auto;padding:20px 16px 150px;max-width:560px}',
  'h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:30px 0 8px}p{color:#9a9a9d;margin:6px 0}',
  'a.btn,button{display:inline-block;background:#53fc18;color:#0b0e0f;font:inherit;font-weight:700;border:0;border-radius:10px;padding:12px 18px;text-decoration:none}',
  'input[type=search],textarea{width:100%;background:#17191b;color:#e7e9ea;border:1px solid #3a3d40;border-radius:10px;padding:12px;font:inherit;-webkit-appearance:none}',
  'input[type=search]:focus,textarea:focus{outline:0;border-color:#53fc18}',
  'textarea{min-height:110px}input[type=file]{color:#9a9a9d;margin:6px 0 10px;max-width:100%}',
  '#hint{color:#9a9a9d;margin:10px 2px 0}#hint:empty{display:none}',
  '.row{display:flex;align-items:center;padding:10px;margin-top:8px;background:#17191b;border:1px solid #24282b;border-radius:12px;cursor:pointer;-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none}',
  '.row.picked{border-color:#53fc18;background:#14200f}.row.ontv{opacity:.55;cursor:default}',
  '.av{width:44px;height:44px;border-radius:50%;background:#2a2e32;color:#b7bbbd;flex:none;margin-right:12px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;overflow:hidden}',
  '.av img{width:100%;height:100%;object-fit:cover}',
  '.mid{flex:1;min-width:0}.name{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sub{color:#9a9a9d;font-size:14px}',
  '.live{color:#fff;background:#e0283b;border-radius:4px;font-size:11px;font-weight:800;padding:1px 5px;margin-left:8px}',
  '.tag{flex:none;margin-left:10px;font-weight:700;font-size:14px;color:#53fc18;border:1px solid #53fc18;border-radius:999px;padding:6px 12px}',
  '.picked .tag{background:#53fc18;color:#0b0e0f}.ontv .tag{color:#9a9a9d;border-color:#3a3d40}',
  'details{margin-top:14px}summary{color:#b7bbbd;cursor:pointer;padding:6px 0}',
  'ul{columns:2;padding-left:18px;color:#b7bbbd;margin:8px 0}',
  '#foot{position:fixed;left:0;right:0;bottom:0;background:#17191b;border-top:1px solid #2f3438;padding:12px 16px;padding-bottom:calc(12px + env(safe-area-inset-bottom))}',
  '#foot>div{max-width:528px;margin:0 auto}#msg{font-weight:700}#msg:empty,#picked:empty{display:none}',
  '#picked{color:#9a9a9d;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#add{width:100%;margin-top:8px}'
].join('');

/* The page's script. It runs on the phone, never here: sharePage() sends this
   function's source, so it can use nothing from this file. boot.slugs is the TV's
   list when the page was made.
   Search results are tapped into a list of picks, which is sent to the TV in one
   go; the TV asks once, and the page then watches `state` until it can say which
   of them made it. */
function sharePageClient(boot) {
  var OFFLINE = 'Could not reach the TV. Is the QR code still on its screen?';
  var tv = boot.slugs.slice();       // channels the TV has
  var results = [], picked = [];     // picked: [{slug, name}]
  var searching = false, typed = null;
  var sending = false, awaiting = null, polls = 0, pollTimer = null;
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function onTv(slug) { return tv.indexOf(slug) !== -1; }
  function slugOf(p) { return p.slug; }
  function nameOf(p) { return p.name; }
  function isPicked(slug) { return picked.map(slugOf).indexOf(slug) !== -1; }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function short(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  }
  function hint(text) { $('hint').textContent = text; }
  function say(text) { $('msg').textContent = text; render(); }

  // Made once per result and kept on it: every tap redraws the rows, and a new
  // picture element each time would blink. The letter shows until (and unless)
  // the picture has loaded.
  function picture(c) {
    if (c.av) return c.av;
    var av = c.av = el('div', 'av', c.name.charAt(0).toUpperCase());
    if (c.pic) {
      var img = el('img');
      img.setAttribute('alt', '');
      img.onload = function () { av.textContent = ''; av.appendChild(img); };
      img.src = c.pic;
    }
    return av;
  }
  function row(c) {
    var state = onTv(c.slug) ? 'ontv' : isPicked(c.slug) ? 'picked' : '';
    var r = el('div', 'row' + (state ? ' ' + state : ''));
    r.appendChild(picture(c));
    var mid = el('div', 'mid'), sub = el('div', 'sub', short(c.followers) + (c.followers === 1 ? ' follower' : ' followers'));
    if (c.live) sub.appendChild(el('span', 'live', 'LIVE'));
    mid.appendChild(el('div', 'name', c.name));
    mid.appendChild(sub);
    r.appendChild(mid);
    r.appendChild(el('span', 'tag', state === 'ontv' ? 'On TV' : state === 'picked' ? 'Picked' : 'Add'));
    r.onclick = function () {
      if (onTv(c.slug)) return;
      if (isPicked(c.slug)) picked = picked.filter(function (p) { return p.slug !== c.slug; });
      else picked.push({ slug: c.slug, name: c.name });
      render();
    };
    return r;
  }
  function render() {
    var box = $('results');
    box.textContent = '';
    results.forEach(function (c) { box.appendChild(row(c)); });
    // While the TV is still dealing with exactly these picks there is nothing to send.
    var same = awaiting && awaiting.map(slugOf).join() === picked.map(slugOf).join();
    var add = $('add');
    add.hidden = !picked.length || sending || !!same;
    add.textContent = 'Add ' + picked.length + ' to TV';
    $('picked').textContent = add.hidden ? '' : picked.map(nameOf).join(', ');
    $('foot').hidden = add.hidden && !$('msg').textContent;
  }

  // One search at a time. An answer for text that has since changed is dropped and
  // the current text searched instead, so the newest thing typed always wins.
  function query() { return $('q').value.replace(/\s+/g, ' ').trim(); }
  function search() {
    var q = query();
    if (q.length < 2) { results = []; hint(''); render(); return; }
    if (searching) return;
    searching = true;
    hint('Searching...');
    fetch('search?q=' + encodeURIComponent(q)).then(function (r) { return r.json(); }).then(function (j) {
      return j.ok ? j.channels : (j.error === 'busy' ? 'Too many searches at once. Try again.' : 'Kick did not answer. Try again.');
    }, function () { return OFFLINE; }).then(function (answer) {
      searching = false;
      if (query() !== q) { search(); return; }
      results = typeof answer === 'string' ? [] : answer;
      hint(typeof answer === 'string' ? answer : results.length ? '' : 'No channel found for "' + q + '".');
      render();
    });
  }
  $('q').oninput = function () { clearTimeout(typed); typed = setTimeout(search, 300); };

  function post(body, done) {
    fetch('restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); })
      .then(function (j) { return j.ok ? '' : 'Not sent: ' + (j.error || 'error'); }, function () { return OFFLINE; })
      .then(done);
  }
  function send(list) {
    sending = true;
    say('Sending...');
    post({ kind: 'names', data: list.map(slugOf) }, function (problem) {
      sending = false;
      if (problem) { say(problem); return; }
      awaiting = list; polls = 0;
      say('Sent. Press OK on the TV to add.');
      clearTimeout(pollTimer);
      pollTimer = setTimeout(poll, 1000);
    });
  }
  function showBackup(names) {
    $('count').textContent = plural(names.length, 'channel') + ' on the TV';
    var ul = $('list');
    ul.textContent = '';
    names.forEach(function (n) { ul.appendChild(el('li', '', n)); });
  }
  function poll() {
    polls++;
    fetch('state').then(function (r) { return r.json(); }).then(function (j) { return j.ok ? j : null; }, function () { return null; }).then(function (j) {
      if (!awaiting) return;
      if (j) { tv = j.slugs; showBackup(j.names); }
      if (j && !j.waiting && j.tv === 'idle') { finish(); return; }
      if (polls >= 120) { awaiting = null; say('Still waiting for the TV. Look at its screen.'); return; }
      say(!j ? OFFLINE : j.tv === 'adding' ? 'Adding on the TV...' : 'Sent. Press OK on the TV to add.');
      pollTimer = setTimeout(poll, 1500);
    });
  }
  function finish() {
    var done = awaiting.filter(function (p) { return onTv(p.slug); });
    var rest = awaiting.filter(function (p) { return !onTv(p.slug); });
    awaiting = null;
    picked = picked.filter(function (p) { return !onTv(p.slug); });
    say([done.length ? 'Added ' + plural(done.length, 'channel') + ' to the TV.' : '',
         rest.length ? 'Not added: ' + rest.map(nameOf).join(', ') + '.' : ''].join(' ').trim());
  }
  $('add').onclick = function () { if (picked.length && !sending) send(picked.slice()); };

  // The same clean-up the TV does, so the page knows what it is waiting for.
  $('send').onclick = function () {
    var seen = [], list = [];
    $('names').value.split(/[\s,;]+/).forEach(function (raw) {
      var s = raw.toLowerCase().replace(/^https?:\/\/(www\.)?kick\.com\//, '').replace(/[\/?#].*$/, '');
      if (!/^[a-z0-9_-]{1,40}$/.test(s) || seen.indexOf(s) !== -1) return;
      seen.push(s);
      if (!onTv(s)) list.push({ slug: s, name: s });
    });
    if (!seen.length) say('Type at least one name.');
    else if (!list.length) say('The TV already has ' + (seen.length === 1 ? 'that channel.' : 'those channels.'));
    else if (!sending) send(list);
  };
  $('file').onchange = function (e) {
    var f = e.target.files[0];
    if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      var d;
      try { d = JSON.parse(rd.result); } catch (x) { say('That file is not a Kick TV backup.'); return; }
      say('Sending...');
      post({ kind: 'backup', data: d }, function (problem) { say(problem || 'Sent. Confirm on the TV.'); });
    };
    rd.readAsText(f);
  };
  render();
}

function sharePage() {
  var names = share.names.map(function (n) { return '<li>' + escapeHtml(n) + '</li>'; }).join('');
  // "<" is escaped so nothing in the data can end the script element early
  var boot = JSON.stringify({ slugs: share.slugs }).replace(/</g, '\\u003c');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    // this page's address is the secret; keep it out of picture requests
    '<meta name="referrer" content="no-referrer">' +
    '<title>Kick TV</title><style>' + SHARE_PAGE_CSS + '</style></head><body>' +
    '<h1>Kick TV</h1><p>Add channels to your TV, or back up your list.</p>' +
    '<h2>Add channels</h2>' +
    '<input id="q" type="search" placeholder="Search Kick" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="search">' +
    '<div id="hint"></div><div id="results"></div>' +
    '<details><summary>Paste a list instead</summary>' +
    '<p>Channel names or kick.com links, one per line or separated by commas.</p>' +
    '<textarea id="names" placeholder="xqc, trainwreckstv" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>' +
    '<p><button id="send">Send to TV</button></p></details>' +
    '<h2>Back up</h2><p id="count">' + share.names.length + (share.names.length === 1 ? ' channel' : ' channels') + ' on the TV</p>' +
    '<details><summary>Show them</summary><ul id="list">' + names + '</ul></details>' +
    '<p><a class="btn" href="backup.json" download="kick-tv-backup.json">Download backup</a></p>' +
    '<h2>Restore</h2><p>Pick a backup file saved from here. The TV asks before it changes anything.</p>' +
    '<input type="file" id="file" accept=".json,application/json">' +
    '<div id="foot" hidden><div><div id="msg"></div><div id="picked"></div><button id="add" hidden></button></div></div>' +
    '<script>(' + sharePageClient.toString() + ')(' + boot + ')</script></body></html>';
}

function shareHandler(req, res) {
  var parts = String(req.url || '').split('?')[0].split('/');   // ['', token, file]
  // share.server: closing the server stops new connections only. A phone that kept
  // one open would otherwise go on being answered after the popup is gone.
  if (!share.server || parts[1] !== share.token || !share.token) {
    res.writeHead(404, { Connection: 'close' }); res.end(); return;
  }
  var file = parts[2] || '';
  function json(code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }
  if (req.method === 'GET' && parts.length === 2) {           // /token -> /token/ so relative links work
    res.writeHead(302, { Location: '/' + share.token + '/' }); res.end(); return;
  }
  if (req.method === 'GET' && file === '') {
    share.visits++;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(sharePage());
    return;
  }
  if (req.method === 'GET' && file === 'backup.json') {
    res.writeHead(200, { 'Content-Type': 'application/json',
      'Content-Disposition': 'attachment; filename="kick-tv-backup.json"', 'Cache-Control': 'no-store' });
    res.end(share.backup);
    return;
  }
  if (req.method === 'GET' && file === 'search') { shareSearch(req, json); return; }
  if (req.method === 'GET' && file === 'state') {
    json(200, { ok: true, tv: share.tv, waiting: !!share.inbox, slugs: share.slugs, names: share.names });
    return;
  }
  if (req.method === 'POST' && file === 'restore') {
    var size = 0, chunks = [], over = false;
    req.on('data', function (c) {
      size += c.length;
      if (size > SHARE_MAX_UPLOAD) { over = true; req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      if (over) return;
      var body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { json(400, { ok: false, error: 'not JSON' }); return; }
      if (!body || (body.kind !== 'backup' && body.kind !== 'names') || body.data === undefined) {
        json(400, { ok: false, error: 'unknown request' }); return;
      }
      // Two uploads can finish between polls, especially during a long import.
      // Only acknowledge work the TV can still collect in this session.
      if (!share.server || parts[1] !== share.token) {
        json(410, { ok: false, error: 'Session ended. Scan the TV code again.' }); return;
      }
      if (share.inbox) {
        json(409, { ok: false, error: 'Another request is waiting. Try again after the TV picks it up.' }); return;
      }
      share.inbox = { kind: body.kind, data: body.data, at: Date.now() };
      json(200, { ok: true });
    });
    return;
  }
  res.writeHead(404); res.end();
}

function startShare(cb) {
  if (share.server) { cb(null); return; }
  var server = http.createServer(shareHandler);
  var triedFallback = false;
  server.on('error', function (e) {
    // our usual port taken (another copy, another app): any free port will do
    if (!triedFallback && e && e.code === 'EADDRINUSE') { triedFallback = true; server.listen(0, '0.0.0.0'); return; }
    if (share.server === server) stopShare();
    cb(String(e && e.message || e));
  });
  server.on('listening', function () {
    share.server = server;
    share.port = server.address().port;
    share.idleTimer = setInterval(function () {
      if (Date.now() - share.lastPoll > SHARE_IDLE_MS) stopShare();
    }, 5000);
    cb(null);
  });
  server.listen(SHARE_PORT, '0.0.0.0');
}

// payload: { token, backup (JSON text), names (display names), slugs (the same
// channels as Kick names them), state (see TV_STATES) }. Called again with the
// same token whenever the app's list changes, which keeps the address.
service.register('shareStart', function (message) {
  var p = message.payload || {};
  if (typeof p.token !== 'string' || !/^[A-Za-z0-9]{12,64}$/.test(p.token) || typeof p.backup !== 'string') {
    message.respond({ ok: false, error: 'bad request' }); return;
  }
  if (share.token !== p.token) share.inbox = null;
  share.token = p.token;
  share.backup = p.backup;
  share.names = Array.isArray(p.names) ? p.names.slice(0, 2000).map(String) : [];
  share.slugs = Array.isArray(p.slugs) ? p.slugs.filter(function (s) { return typeof s === 'string' && SLUG_RE.test(s); }).slice(0, 2000) : [];
  share.tv = TV_STATES[p.state] === true ? p.state : 'idle';
  share.lastPoll = Date.now();
  startShare(function (err) {
    if (err) { message.respond({ ok: false, error: err }); return; }
    message.respond({ ok: true, port: share.port, addresses: lanAddresses() });
  });
});

// Hands over whatever the phone sent since the last poll (once), and keeps the server
// alive. payload: { token, state }. An app in the middle of adding channels cannot
// take more, so what arrived meanwhile waits for its next free poll.
service.register('sharePoll', function (message) {
  var p = message.payload || {};
  share.lastPoll = Date.now();
  var running = !!share.server && p.token === share.token;
  var state = TV_STATES[p.state] === true ? p.state : 'idle';
  var inbox = running && state !== 'adding' ? share.inbox : null;
  if (inbox) share.inbox = null;
  // handing something over puts a question on the TV, before the app's next poll can say so
  if (running) share.tv = inbox ? 'asking' : state;
  message.respond({ ok: true, running: running, visits: running ? share.visits : 0, inbox: inbox });
});

service.register('shareStop', function (message) {
  stopShare();
  message.respond({ ok: true });
});

// LG: hand every method to the Luna bus. Samsung has no webos-service: there the
// Tizen wrapper sets KICKTV_HOST before requiring this file and serves `handlers`.
if (process.env.KICKTV_HOST !== 'tizen') {
  var Service = require('webos-service');
  var luna = new Service('com.barisahmet.kicktv.service');
  Object.keys(handlers).forEach(function (name) { luna.register(name, handlers[name]); });
}
if (typeof module !== 'undefined' && module.exports) module.exports = { handlers: handlers };
