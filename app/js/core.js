'use strict';
/*
  Kick TV. This app opens on a stream instead of a menu. When it starts it
  plays the last channel you watched, or the first one that happens to be live,
  and the sidebar is where you do everything else, like watch, add, remove,
  pin, and refresh.

  It is written in plain old ES5 with XMLHttpRequest on purpose. The browser
  engine on older webOS TVs does not have fetch or newer JavaScript features.
*/

var PLAYER_REFRESH_MS = 30000; // how often we refresh the list while a stream plays

// The remote's key codes. They differ between LG and Samsung (see platform.js).
var KEY = Platform.keys;

var state = {
  mode: 'player',        // which screen is showing: player, add, or confirm
  order: [],             // channel names in the order they appear in the list
  channels: {},          // channel name to the data we fetched for it
  hls: null,
  current: null,         // the channel playing right now, or null when nothing is on
  sidebarOpen: false,
  sideItems: [],         // the rows in the sidebar, with the Add row at the end
  sideFocus: 0,          // which sidebar row is highlighted
  playerToolFocus: -1,   // -1 = channel list, 0 = Quality, 1 = Settings
  playerTimer: null,
  toastTimer: null,
  idleTimer: null,       // closes the sidebar again once you stop touching it
  notifyTimer: null,
  notifyWaitTimer: null,
  notifyQueue: [],
  notifyCurrent: null,
  wasLive: {},           // who was live last time, so we can tell when someone comes online
  baselineSet: false,    // the first load only records live status, so we do not alert for everyone
  netDown: false,        // true when the last refresh could not reach Kick at all
  downRetry: false,      // true while a quick retry is already queued, so we do not stack them
  ready: false,          // false until the first load finishes; the splash ignores input until then
  quitArmed: false,      // set after the first Back press, so the next Back exits
  quitTimer: null,
  backOpenedSidebar: false,  // Back brought the channel list up, so Back again arms the exit

  tempChannel: null,     // a browsed channel that is playing but not in the follow list
  lastFetch: 0,          // when favorites were last refreshed (to avoid redundant fetches)
  vod: null,             // set to a past-video descriptor while a VOD is playing
  vodReturn: null,       // the live channel to go back to when the VOD ends or you exit
  preserveLastVodDuringLive: false,
  vodRecoveryInFlight: false,
  vodRecoveryRetryTimer: null,
  offlineExpanded: false,
  suppressNudgeUntil: 0  // after a deliberate hide, pointer moves will not reopen the UI until this time
};
var IDLE_MS = 10000;
var NUDGE_SUPPRESS_MS = 10000;   // grace after click/Back hides the sidebar

// Playback state and the numbers that control how we recover from drops.
var PB = { slug: null, active: false, reloading: false,
           netRetries: 0, mediaRetries: 0,
           recoverCount: 0, reconnects: 0, lastError: '',
           watchdog: null, reconnectTimer: null, lastTime: -1, stallCount: 0,
           userSeekUntil: 0, rewound: false };
var MAX_NET_RETRY = 6;     // quiet reload tries before we go fetch a brand new stream link
var MAX_MEDIA_RETRY = 3;   // decode recovery tries before we reload the whole stream
var WATCHDOG_MS = 5000;    // how often the freeze checker runs
var STALL_TICKS = 3;       // three checks with no progress, about fifteen seconds, counts as frozen
// Decoder-freeze guard (see startFreezeGuard): short picture holds that end in a jump.
var FREEZE_SAMPLE_MS = 100;       // how often the play position is sampled
var FREEZE_MIN_MS = 300;          // a held picture this long, with buffer ahead, is one freeze
var FREEZE_HITS = 3;              // this many freezes...
var FREEZE_WINDOW_MS = 30000;     // ...inside this window means the decoder is out of sync
var FREEZE_QUIET_MS = 8000;       // ignore holds right after a start or a seek
var FREEZE_COOLDOWN_MS = 120000;  // at most one in-place reconnect per two minutes

/* Favorites, pins, and last watched */
// The follow list exists only here, so a value that will not read back as a list
// is set aside under '<key>.corrupt'. Mutating callers use strict reads so a
// storage failure cannot turn a whole list into a new one containing one row.
function lsGet(key, strict) {
  var raw = null;
  try { raw = localStorage.getItem(key); } catch (e) { if (strict) throw e; return []; }
  if (raw === null) return [];
  var val;
  try { val = JSON.parse(raw); } catch (e) { val = undefined; }
  if (Array.isArray(val)) return val;
  if (strict) throw new Error('Invalid saved list');
  if (val === null) return [];
  try { localStorage.setItem(key + '.corrupt', raw); } catch (e) {}
  return [];
}
// Prepare changes on private copies. Verify each write before publishing any
// cache changes. If a later key fails (e.g. removing a pinned channel), undo
// earlier writes in reverse order, preserving absent keys and the exact bytes.
function saveLists(changes) {
  var written = [];
  try {
    Object.keys(changes).forEach(function (key) {
      var value = JSON.stringify(changes[key]), before = localStorage.getItem(key);
      if (value === before || (before === null && value === '[]')) return;
      localStorage.setItem(key, value);
      written.push({ key: key, before: before });
      if (localStorage.getItem(key) !== value) throw new Error('Channel save failed');
    });
  } catch (e) {
    while (written.length) {
      var old = written.pop();
      try {
        if (old.before === null) localStorage.removeItem(old.key);
        else localStorage.setItem(old.key, old.before);
      } catch (ignored) { favoritesMemo = pinnedMemo = null; }
    }
    return false;
  }
  if (changes['kicktv.added'] || changes['kicktv.removed']) favoritesMemo = null;
  if (changes['kicktv.pinned']) pinnedMemo = changes['kicktv.pinned'].slice();
  return true;
}
function lsSet(key, val) {
  var changes = {};
  changes[key] = val;
  return saveLists(changes);
}
var favoritesMemo = null, favoritesMembership = Object.create(null);
function getFavorites() {
  if (favoritesMemo) return favoritesMemo.slice();
  var removed = lsGet('kicktv.removed'), added = lsGet('kicktv.added'), favs = [];
  SEED_FAVORITES.forEach(function (s) { if (removed.indexOf(s) === -1) favs.push(s); });
  added.forEach(function (s) {
    if (favs.indexOf(s) === -1 && removed.indexOf(s) === -1) favs.push(s);
  });
  favoritesMemo = favs;
  favoritesMembership = Object.create(null);
  favs.forEach(function (slug) { favoritesMembership[slug] = true; });
  return favs.slice();
}
function isFavorite(slug) { if (!favoritesMemo) getFavorites(); return favoritesMembership[slug] === true; }
function addFavorites(slugs, pins, retryOrder) {
  var added, removed, pinned;
  try {
    added = lsGet('kicktv.added', true);
    removed = lsGet('kicktv.removed', true);
    if (pins && pins.length) pinned = lsGet('kicktv.pinned', true);
  } catch (e) { return false; }
  slugs.forEach(function (slug) {
    if (added.indexOf(slug) >= 0 || SEED_FAVORITES.indexOf(slug) >= 0) return;
    // A retry fills its original gap before the next already-saved name.
    // The order adjustment belongs to the same verified write as the add.
    if (retryOrder) {
      for (var i = retryOrder.indexOf(slug) + 1; i < retryOrder.length; i++) {
        var at = added.indexOf(retryOrder[i]);
        if (at >= 0) { added.splice(at, 0, slug); return; }
      }
    }
    added.push(slug);
  });
  removed = removed.filter(function (slug) { return slugs.indexOf(slug) < 0; });
  var changes = { 'kicktv.added': added, 'kicktv.removed': removed };
  if (pinned) {
    pins.forEach(function (slug) {
      if (pinned.indexOf(slug) < 0 && (slugs.indexOf(slug) >= 0 || isFavorite(slug))) pinned.push(slug);
    });
    changes['kicktv.pinned'] = pinned;
  }
  return saveLists(changes);
}
function addFavorite(slug) { return addFavorites([slug]); }
function removeFavorite(slug) {
  var added, removed, pinned;
  try {
    added = lsGet('kicktv.added', true);
    removed = lsGet('kicktv.removed', true);
    pinned = lsGet('kicktv.pinned', true);
  } catch (e) { return false; }
  if (SEED_FAVORITES.indexOf(slug) !== -1 && removed.indexOf(slug) < 0) removed.push(slug);
  function keep(s) { return s !== slug; }
  return saveLists({ 'kicktv.added': added.filter(keep), 'kicktv.removed': removed,
                     'kicktv.pinned': pinned.filter(keep) });
}
// isPinned is asked hundreds of times per sort pass. Keep the cache read-only.
var pinnedMemo = null;
function getPinned() {
  if (!pinnedMemo) pinnedMemo = lsGet('kicktv.pinned');
  return pinnedMemo;
}
function savePinned(list) { return lsSet('kicktv.pinned', list); }
function isPinned(slug) { return getPinned().indexOf(slug) !== -1; }
function togglePin(slug) {
  var pinned;
  try { pinned = lsGet('kicktv.pinned', true); } catch (e) { return null; }
  var i = pinned.indexOf(slug);
  if (i === -1) pinned.push(slug); else pinned.splice(i, 1);
  return savePinned(pinned) ? i === -1 : null;
}
function saveLast(slug) { try { localStorage.setItem('kicktv.last', slug); } catch (e) {} }
function loadLast() { try { return localStorage.getItem('kicktv.last'); } catch (e) { return null; } }

/* Cached channel list. The last successful refresh is persisted so the next
   launch can render the sidebar and home screen instantly while the real fetch
   runs. Playback URLs are never cached (they expire), so cached entries can be
   shown but never played from directly — startup still waits for fresh data. */
function saveChannelCache() {
  try {
    var out = { version: 1, updated: Date.now(), order: state.order, channels: {} };
    for (var i = 0; i < state.order.length; i++) {
      var s = state.order[i], c = state.channels[s];
      if (!c) continue;
      out.channels[s] = { slug: s, name: c.name, avatar: c.avatar, live: c.live,
                          viewers: c.viewers, title: c.title, category: c.category,
                          categorySlug: c.categorySlug || '', startedAt: c.startedAt || null,
                          playbackUrl: null, channelId: c.channelId || null, chatroomId: c.chatroomId || null,
                          userId: c.userId || null };
    }
    localStorage.setItem('kicktv.channelcache', JSON.stringify(out));
  } catch (e) {}
}
function loadChannelCache() {
  try {
    var data = JSON.parse(localStorage.getItem('kicktv.channelcache'));
    if (!data || data.version !== 1 || !data.channels) return;
    var favs = getFavorites(), order = [];
    for (var i = 0; i < (data.order || []).length; i++) {
      var s = data.order[i];
      if (favs.indexOf(s) !== -1 && data.channels[s]) {
        state.channels[s] = data.channels[s];
        order.push(s);
      }
    }
    state.order = order;
  } catch (e) {}
}

