/* Restore is staged while playback runs, then applied before the next boot
   reads any settings. The old page's pagehide/timers only touch the old profile.
   A durable journal keeps an interrupted replacement recoverable. ES5 for TV. */
var BackupRestore = (function () {
  var PENDING = 'kicktvbak.pendingrestore', BEFORE = 'kicktvbak.beforerestore';
  function managed(key) {
    return key.indexOf('kicktv.') === 0 && key !== 'kicktv.channelcache' && key !== 'kicktv.lastplay';
  }
  function record(x) { return x && typeof x === 'object' && !Array.isArray(x); }
  function check(ok) { if (!ok) throw new Error('Invalid backup data'); }
  function slug(s) { return typeof s === 'string' && /^[a-z0-9_-]{1,40}$/i.test(s) && s !== '__proto__'; }
  function list(items, valid) { check(Array.isArray(items) && items.every(valid)); }
  function nonnegative(n) { return typeof n === 'number' && isFinite(n) && n >= 0; }
  function recordingKey(key) {
    var sep = key.indexOf(':'), id = key.slice(sep + 1);
    if (sep < 1 || !slug(key.slice(0, sep))) return false;
    // vodProgressKey falls back to a source URL or created_at|duration
    // when the catalogue does not supply an ID. Either half may be empty.
    if (/^[a-z0-9_.~-]+$/i.test(id) || /^https?:\/\/\S+$/i.test(id)) return true;
    var parts = id.split('|');
    return parts.length === 2 && id !== '|' &&
      (!parts[0] || isFinite(Date.parse(parts[0]))) &&
      (!parts[1] || (/^\d+(\.\d+)?$/.test(parts[1]) && isFinite(+parts[1])));
  }
  function recordings(value, live) {
    check(record(value) && value.version === 1 && record(value.items));
    Object.keys(value.items).forEach(function (id) {
      var entry = value.items[id];
      check(record(entry) && (live ? slug(id) : recordingKey(id)));
      if (entry.name !== undefined) check(typeof entry.name === 'string');
      if (entry.title !== undefined) check(typeof entry.title === 'string');
      if (entry.updated !== undefined) check(nonnegative(entry.updated));
      if (live) {
        check(typeof entry.sessionStartedAt === 'string' && isFinite(Date.parse(entry.sessionStartedAt)));
        check(nonnegative(entry.leftAtMs) && nonnegative(entry.offsetSec));
        if (entry.watchedSec !== undefined) check(nonnegative(entry.watchedSec));
      } else {
        check(nonnegative(entry.position));
        if (entry.duration !== undefined) check(nonnegative(entry.duration));
        if (entry.watched !== undefined) check(typeof entry.watched === 'boolean');
        if (entry.dismissed !== undefined) check(typeof entry.dismissed === 'boolean');
      }
    });
  }
  function settings(value) {
    check(record(value));
    Object.keys(value).forEach(function (field) {
      var v = value[field];
      if (/^(chat|lowlatency|autoadvance|autoSkipWatched|hideOffline|diagnostics|hideBots|raidFollow|livePreviews|dim|rememberDim|qualityAlert|chatSeparate|chatTimestamps|chatEvents|chatPinned|chatResizePreview)$/.test(field)) check(typeof v === 'boolean');
      if (/^(dimStrength|notifySec|saverMin|chatDelay|chatTransparency)$/.test(field)) check(typeof v === 'number' && isFinite(v));
      if (/^(dimScope|uiText|alerts|chatSize|chatOpacity|chatBackground|chatBots|chatEmotes)$/.test(field)) check(typeof v === 'string');
    });
  }
  // Validate known structured values without rewriting bytes or discarding older
  // installations' optional keys. Early v1 files used a single language name.
  function validate(key, raw) {
    var v;
    switch (key) {
      case 'kicktv.added': case 'kicktv.removed': case 'kicktv.pinned':
        list(JSON.parse(raw), slug); break;
      case 'kicktv.settings': settings(JSON.parse(raw)); break;
      case 'kicktv.chatprefs':
        v = JSON.parse(raw);
        check(record(v) && v.version === 1 && record(v.profiles));
        settings(v.defaults);
        Object.keys(v.profiles).forEach(function (s) { check(slug(s)); settings(v.profiles[s]); });
        if (v.order !== undefined) list(v.order, slug);
        break;
      case 'kicktv.quality': check(/^(auto(:[1-9][0-9]{0,4})?|0|[1-9][0-9]*)$/.test(raw)); break;
      case 'kicktv.watchtime':
        v = JSON.parse(raw);
        check(record(v));
        Object.keys(v).forEach(function (s) {
          var entry = v[s];
          check(slug(s) && record(entry) &&
                typeof entry.s === 'number' && isFinite(entry.s) && entry.s >= 0 &&
                typeof entry.t === 'number' && isFinite(entry.t) && entry.t >= 0);
        });
        break;
      case 'kicktv.browselang':
        if (!/^[a-z]+$/i.test(raw)) list(JSON.parse(raw), function (s) { return typeof s === 'string' && !!s; });
        break;
      case 'kicktv.pinnedcats': case 'kicktv.blockedcats':
        list(JSON.parse(raw), function (x) { return record(x) && typeof x.slug === 'string' && !!x.slug && typeof x.name === 'string'; });
        break;
      case 'kicktv.recent':
        list(JSON.parse(raw), function (x) { return record(x) && slug(x.slug) && typeof x.t === 'number' && isFinite(new Date(x.t).getTime()); });
        break;
      case 'kicktv.vodprogress': case 'kicktv.livemarks':
        recordings(JSON.parse(raw), key === 'kicktv.livemarks');
        break;
      case 'kicktv.lastvod':
        v = JSON.parse(raw);
        check(record(v) && v.version === 1 && slug(v.slug) && typeof v.id === 'string' && v.id);
        break;
    }
  }
  function profile(value, original) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid backup data');
    var out = Object.create(null);
    Object.keys(value).forEach(function (key) {
      if (!managed(key)) return;
      if (typeof value[key] !== 'string') throw new Error('Invalid backup value');
      if (!original) validate(key, value[key]);
      out[key] = value[key];
    });
    return out;
  }
  function read(file) {
    check(record(file) && file.app === 'com.barisahmet.kicktv');
    if (file.v !== 1) throw new Error('Unsupported backup version');
    var storage = profile(file.storage);
    if (file.channels !== undefined) list(file.channels, function (s) { return typeof s === 'string'; });
    // Display names are not channel IDs. Never infer an empty replacement from
    // a truncated file that still claims to have channels.
    if (!storage['kicktv.added'] && !storage['kicktv.removed']) check(file.channels && !file.channels.length);
    return storage;
  }
  function previous() {
    try {
      var file = JSON.parse(localStorage.getItem(BEFORE));
      if (!file) return null;
      // An empty profile is also a legitimate local snapshot.
      file.channels = [];
      file.storage = read(file);
      return file;
    } catch (e) { return null; }
  }
  function snapshot() {
    var out = Object.create(null);
    for (var i = 0; i < localStorage.length; i++) {
      var key = localStorage.key(i);
      if (key && managed(key)) out[key] = localStorage.getItem(key);
    }
    return out;
  }
  function replace(value) {
    Object.keys(snapshot()).forEach(function (key) { localStorage.removeItem(key); });
    Object.keys(value).forEach(function (key) { localStorage.setItem(key, value[key]); });
  }
  function queue(value) {
    var next = profile(value);
    if (localStorage.getItem(PENDING) !== null) throw new Error('A restore is already pending');
    // setItem is atomic: quota failure here leaves all current data untouched.
    localStorage.setItem(PENDING, JSON.stringify({ version: 1, phase: 'pending', next: next }));
  }
  // Keep BEFORE untouched while replacing. PENDING holds the active profile
  // until it can be published as the next recovery snapshot. A crash during
  // replacement rolls back. A crash during publication finishes publication.
  function rollback(saved) {
    if (!saved || saved.app !== 'com.barisahmet.kicktv' || saved.v !== 1) throw new Error('Missing recovery backup');
    replace(profile(saved.storage, true)); // preserve the pre-restore bytes
    localStorage.removeItem(PENDING);
    return { ok: true, status: 'rolledback' };
  }
  function publish(journal) {
    var saved = journal.original;
    check(record(saved) && saved.app === 'com.barisahmet.kicktv' && saved.v === 1);
    profile(saved.storage, true);
    var raw = JSON.stringify(saved);
    if (localStorage.getItem(BEFORE) !== raw) {
      try { localStorage.setItem(BEFORE, raw); }
      catch (e) {
        journal.phase = 'replacing';
        localStorage.setItem(PENDING, JSON.stringify(journal));
        return rollback(saved);
      }
    }
    localStorage.removeItem(PENDING);
    return { ok: true, status: 'restored' };
  }
  function recover() {
    try {
      var raw = localStorage.getItem(PENDING);
      if (raw === null) return { ok: true, status: 'none' };
      var journal = JSON.parse(raw);
      if (!journal || journal.version !== 1) throw new Error('Invalid recovery record');
      if (journal.phase === 'applying' || journal.phase === 'rollback') {
        // Legacy builds used BEFORE for undo. Release any leftover payload
        // before restoring the active keys on quota-constrained TVs.
        try { localStorage.setItem(PENDING, JSON.stringify({ version: 1, phase: 'rollback' })); } catch (e) {}
        return rollback(JSON.parse(localStorage.getItem(BEFORE)));
      }
      if (journal.phase === 'replacing') return rollback(journal.original);
      if (journal.phase === 'publishing') return publish(journal);
      if (journal.phase !== 'pending') throw new Error('Invalid recovery phase');
      var next;
      try {
        // Even an older build may have staged invalid data. Pending guarantees
        // no active key has changed yet, so rejection need not block startup.
        next = profile(journal.next);
        journal = { version: 1, phase: 'replacing', original: {
          app: 'com.barisahmet.kicktv', v: 1, at: new Date().toISOString(), storage: snapshot()
        } };
        localStorage.setItem(PENDING, JSON.stringify(journal));
      } catch (e) {
        localStorage.removeItem(PENDING);
        return { ok: true, status: 'rolledback' };
      }
      try {
        replace(next);
        journal.phase = 'publishing';
        localStorage.setItem(PENDING, JSON.stringify(journal));
      } catch (e) { return rollback(journal.original); }
      return publish(journal);
    } catch (e) {
      // Keep the journal and stop boot: loading a partial profile would let
      // background writers destroy the only recoverable state.
      return { ok: false, status: 'blocked' };
    }
  }
  return { read: read, previous: previous, queue: queue, recover: recover };
})();
