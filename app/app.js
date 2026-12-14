'use strict';
/*
  The app is split into plain classic scripts under js/, loaded in order by
  index.html (core, api, playback, ... input) and sharing one global scope.
  This file loads last and boots it. Keep code that runs at load time from
  calling a function defined in a later file: declarations only hoist within
  their own file.
*/

/* Startup */
document.addEventListener('visibilitychange', function () {
  if (backupRestoreBlocked) return;
  if (document.hidden) {
    cancelReturnCheck(); suspendVodNext();
    saveVodProgress(true); saveLiveMark(true); pauseNotify();
    // Nobody is reading chat while another app is in front; parsing a busy room
    // for hours is wasted CPU. The setting is untouched, so it reconnects on return.
    if (chat.want || chatReplay.on) disconnectChat();
    // Another app owns the screen. Polling on regardless costs a Luna round trip for
    // every channel every ninety seconds for nobody; the visible branch below already
    // refetches on the way back, so nothing goes stale.
    stopPlayerPoll();
    return;
  }
  if (state.ready) startPlayerPoll();
  flushChatRender();
  if (state.current || state.vod) syncChat();    // reconnect what the background dropped
  refreshOnReturn();
  pumpNotify();
});
window.addEventListener('pagehide', function () { saveVodProgress(true); saveLiveMark(true); });
var returnRefreshPending = false, returnRefreshAt = 0;
function refreshOnReturn() {
  if (backupRestoreBlocked || document.hidden) return;
  checkPlaybackOnReturn();
  if (returnRefreshPending || (Date.now() - returnRefreshAt < 1500 && !state.netDown)) return;
  returnRefreshPending = true;
  fetchFavorites(function () {
    returnRefreshPending = false; returnRefreshAt = Date.now();
    if (document.hidden) return;
    if (state.sidebarOpen) renderSidebar();
    if (state.ready && !state.current && !state.vod) {
      if (state.netDown) { showNothing(); scheduleDownRetry(); }
      else retryLastVodAfterReconnect();
    }
  });
}
window.addEventListener('online', refreshOnReturn);
window.addEventListener('offline', function () {
  setNetDown(true);
  if (state.sidebarOpen) renderSidebar();
});
// The startup live chain is explicit rather than relying on sidebar sort order:
// last successful live stream, first live pin, then the first other live stream.
function startupLiveTarget() {
  var last = loadLast();
  var c, slug;
  if (last && state.order.indexOf(last) !== -1) {
    c = state.channels[last];
    if (c && c.live && c.playbackUrl) return last;
  }
  for (var i = 0; i < state.order.length; i++) {
    slug = state.order[i]; c = state.channels[slug];
    if (c && c.live && c.playbackUrl && !isChannelBlocked(c) && isPinned(slug)) return slug;
  }
  for (var j = 0; j < state.order.length; j++) {
    slug = state.order[j]; c = state.channels[slug];
    if (c && c.live && c.playbackUrl && !isChannelBlocked(c)) return slug;
  }
  return null;
}
// A saved VOD contains only a channel slug and stable recording id. Resolve it
// through Kick on every launch so deleted/gated recordings fall through and
// expiring HLS URLs are never restored from localStorage.
function resumeLastVodAtStartup(done) {
  var marker = loadLastVod();
  if (!marker) { done(false, false); return; }
  // If none of the favorite lookups could reach Kick, the VOD lookup cannot
  // succeed either. Keep the marker and show the offline screen immediately.
  if (state.netDown) { done(false, true); return; }
  var choice = startupChoice;
  document.getElementById('idle-load').className = '';
  return lookupRecording(marker.slug, marker.id, function (err, list, index) {
    document.getElementById('idle-load').className = 'hidden';
    var currentMarker = loadLastVod();
    if (choice !== startupChoice || !currentMarker || currentMarker.slug !== marker.slug ||
        currentMarker.id !== marker.id || state.current || state.vod || startupRecoveryUiBusy()) {
      done(false, true); return;
    }
    if (err) {
      if (err === 'missing') clearLastVodMatch(marker.slug, marker.id);
      done(false, err !== 'missing');
      return;
    }
    // Older builds may have persisted a legacy alias for a modern progress
    // entry. An explicit dismissal still wins after resolving that alias.
    var saved = loadVodProgress().items[vodProgressKey(marker.slug, list[index])];
    if (saved && saved.dismissed) {
      clearLastVodMatch(marker.slug, marker.id);
      done(false, false); return;
    }
    if (!state.channels[marker.slug]) {
      state.channels[marker.slug] = offlineStub(marker.slug);
      state.channels[marker.slug].name = marker.name || marker.slug;
    }
    vods.slug = marker.slug;
    vods.list = list;
    vods.gridIdx = index;
    state.vodReturn = startupLiveTarget();
    playVod(list[index], list.slice(), index, marker.slug);
    done(true, false);
  });
}
function startupRecoveryUiBusy() {
  return document.hidden || state.mode !== 'player' || state.sidebarOpen || saver.on || anyPanelOpen();
}
var startupChoice = 0, startupRequest = null, startupAbandoned = false, splashTimer = null;
function cancelStartupChoice() {
  if (startupAbandoned) return;
  startupAbandoned = true; startupChoice++;
  clearTimeout(splashTimer);
  clearTimeout(state.vodRecoveryRetryTimer);
  if (document.getElementById('idle').className === 'splash') showNothing();
  stopVodRequest(startupRequest); startupRequest = null;
  state.vodRecoveryInFlight = false;
  document.getElementById('idle-load').className = 'hidden';
}
function retryLastVodAfterReconnect() {
  if (!state.ready || state.current || state.vod || state.netDown || state.vodRecoveryInFlight) return;
  if (startupAbandoned || !loadLastVod()) { showNothing(); return; }
  if (startupRecoveryUiBusy()) {
    clearTimeout(state.vodRecoveryRetryTimer);
    state.vodRecoveryRetryTimer = setTimeout(retryLastVodAfterReconnect, 1000);
    return;
  }
  state.vodRecoveryInFlight = true;
  startupRequest = resumeLastVodAtStartup(function (resumed, retryable) {
    state.vodRecoveryInFlight = false;
    if (resumed || startupAbandoned || state.current || state.vod) return;
    if (startupRecoveryUiBusy()) {
      clearTimeout(state.vodRecoveryRetryTimer);
      state.vodRecoveryRetryTimer = setTimeout(retryLastVodAfterReconnect, 1000);
      return;
    }
    var target = startupLiveTarget();
    if (target) play(target, retryable); else showNothing();
  });
}
var backupRestoreNotice = '';
var backupRestoreBlocked = false;
// Becomes interactive exactly once, whichever path gets here first.
function markBootReady() {
  if (state.ready) return false;
  state.ready = true;
  if (backupRestoreNotice) { toast(backupRestoreNotice); backupRestoreNotice = ''; }
  startPlayerPoll();
  prepareSidebarSoon();
  setTimeout(function () { warmPreviews(false); }, 3000);   // after playback has its start
  return true;
}
function bootChoiceSuperseded() {
  return startupAbandoned || state.current || state.vod || startupRecoveryUiBusy();
}
// Input and cached Channels are available before the first reply. Automatic
// choice only waits for candidates ahead of it: saved VOD, last live, then
// the most watched live pin, then the most watched unblocked live channel.
function startDirectory() {
  var favs = getFavorites(), last = loadLast(), marker = loadLastVod();
  var pins = favs.filter(isPinned), answered = Object.create(null);
  var waitingVod = !!marker, preserve = false, finished = false, chosen = false;
  var redraw = null, showCached = false;
  clearTimeout(splashTimer);
  favs.forEach(function (slug) {
    if (!state.channels[slug]) {
      state.channels[slug] = offlineStub(slug);
      state.channels[slug].loading = true;
      state.order.push(slug);
    }
  });
  markBootReady();
  function paint() {
    redraw = null;
    if (state.sidebarOpen) renderSidebar();
    if ((showCached || startupAbandoned) && !state.current && !state.vod && !anyPanelOpen() && favs.length) showNothing();
  }
  function choose() {
    if (chosen || waitingVod || bootChoiceSuperseded()) return;
    function chooseLive(slug, allowBlocked) {
      var c = state.channels[slug];
      if (!c || !answered[slug] || !c.live || !c.playbackUrl || (!allowBlocked && isChannelBlocked(c))) return false;
      clearTimeout(splashTimer);
      chosen = true;
      play(slug, preserve, answered[slug]);
      return true;
    }
    if (last && (!(last in answered) || chooseLive(last, true))) return;
    // Preserve the original viewer-count order, including ties. Never let
    // an early network reply or a cached live flag win the selection.
    var best = null;
    for (var i = 0; i < pins.length; i++) {
      var pin = pins[i], channel = state.channels[pin];
      if (!(pin in answered)) return;
      if (answered[pin] && channel && channel.live && channel.playbackUrl && !isChannelBlocked(channel) &&
          (!best || channel.viewers > state.channels[best].viewers)) best = pin;
    }
    if (best && chooseLive(best)) return;
    if (!finished) return;
    for (var j = 0; j < state.order.length; j++) if (chooseLive(state.order[j])) return;
    clearTimeout(splashTimer);
    if (!getFavorites().length && !state.netDown) {
      showState('empty');
      openBrowse();
    } else {
      showNothing();
      if (state.netDown) scheduleDownRetry();
    }
  }
  function progress(slug, err, raw) {
    answered[slug] = err ? null : raw;
    choose();
    if (!redraw && (state.sidebarOpen || (showCached && !state.current && !state.vod))) redraw = setTimeout(paint, 120);
  }
  var cachedUrl = !marker && last && state.channels[last] && state.channels[last].live && recallPlayback(last);
  if (cachedUrl) {
    state.channels[last].playbackUrl = cachedUrl;
    chosen = true; play(last);
  } else if (favs.length) {
    // Keep the familiar splash during a normal launch. The remote works
    // immediately, and a slow launch still exposes cached home tiles after 8s.
    splashTimer = setTimeout(function () {
      if (!chosen && !bootChoiceSuperseded()) { showCached = true; paint(); }
    }, 8000);
  }
  if (marker) {
    state.vodRecoveryInFlight = true;
    startupRequest = resumeLastVodAtStartup(function (resumed, retryable) {
      state.vodRecoveryInFlight = false; waitingVod = false; preserve = retryable; chosen = resumed;
      if (resumed) clearTimeout(splashTimer);
      choose();
    });
  }
  if (!chosen && last && !isFavorite(last)) {
    apiGet(last, function (err, raw) {
      if (bootChoiceSuperseded()) return;
      if (!err) state.channels[last] = normalize(last, raw);
      progress(last, err, raw);
    });
  }
  fetchFavorites(function () {
    finished = true;
    if (state.vod && !state.vodReturn) state.vodReturn = startupLiveTarget();
    choose(); clearTimeout(redraw); paint();
    if (state.netDown && !state.current && !state.vod) scheduleDownRetry();
  }, false, progress);
}
(function boot() {
  var restored = BackupRestore.recover();
  if (!restored.ok) {
    backupRestoreBlocked = true;
    showState('lost');
    document.getElementById('idle-msg').textContent = 'Could not restore your backup. Restart the app to retry.';
    return;
  }
  if (restored.status === 'restored') backupRestoreNotice = 'Backup restored.';
  else if (restored.status === 'rolledback') backupRestoreNotice = 'Restore failed. Your previous data was kept.';
  setMode('player');
  loadQualityPref();
  loadSettings();
  ChatWindow.init();
  if (window.UIPolish) UIPolish.init();
  getFirstRun();      // stamp the baseline before any offline row can render
  loadChannelCache();                         // instant sidebar/home data while the real fetch runs
  applyDim();
  applyChatStyle();                           // apply chat appearance and layout
  syncDiagnostics();
  startWatchStatus();
  loadAppVersion();                           // populate the version chip in Settings promptly
  setTimeout(checkForUpdate, 3000);           // check GitHub for a newer release, once the app has settled
  state.lastInput = Date.now();
  setInterval(checkSaver, 1000);              // burn-in guard checks in every second — see checkSaver
  showState('splash');
  startDirectory();
})();
