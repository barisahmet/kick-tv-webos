'use strict';
/* Backup, restore and adding channels through a phone, opened from the Settings
   row. The service serves a page on the home network while this popup is open; the
   TV shows its address as a QR code. On that page the phone searches Kick and picks
   channels, or sends a backup file. Whatever it sends waits here until it is
   confirmed on the TV, and the page is told how that went (see backupTvState). */
var BACKUP_POLL_MS = 2000, BACKUP_BATCH_SIZE = 10;
// Machine-local or big, and rebuilt on their own: not worth carrying to another TV.
var BACKUP_SKIP_KEYS = { 'kicktv.channelcache': true, 'kicktv.lastplay': true };
var backup = { open: false, token: '', timer: null, url: '', inbox: null, waiting: [], choice: 0, choices: [], busy: false, starting: false, stale: false, importJob: null, retryNames: [] };

// The service's share methods (see platform.js for how it is reached). cb(null,
// answer) when the service says ok, else cb(error).
function lunaCall(method, params, cb) {
  Platform.call(method, params || {}, 8000, function (err, msg) {
    if (err) { cb(err); return; }
    var r = null;
    try { r = JSON.parse(msg); } catch (e) {}
    if (r && r.ok) cb(null, r); else cb((r && r.error) || 'service');
  });
}
function backupToken() {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789', out = '';
  var bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  for (var i = 0; i < bytes.length; i++) out += chars.charAt(bytes[i] % chars.length);
  return out;
}
function backupSnapshot() {
  var storage = {};
  try {
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf('kicktv.') === 0 && !BACKUP_SKIP_KEYS[k] && !/\.corrupt$/.test(k)) storage[k] = localStorage.getItem(k);
    }
  } catch (e) { return null; }
  var favs = getFavorites();
  return { app: 'com.barisahmet.kicktv', v: 1, at: new Date().toISOString(),
           channels: favs.map(function (s) { return (state.channels[s] && state.channels[s].name) || s; }),
           storage: storage };
}

function openBackup() {
  if (backup.open) return;
  backup.starting = backup.stale = false;
  backup.importJob = null; backup.retryNames = [];
  updateBackupImportButtons();
  backup.open = true;
  backup.token = backupToken();
  backup.inbox = null; backup.waiting = []; backup.url = ''; backup.busy = false;
  // the Settings row's description balloon would sit over the QR code
  clearTimeout(settingDescTimer);
  document.getElementById('settings-desc').className = 'hidden';
  document.getElementById('backupmodal').className = '';
  document.getElementById('backup-ask').className = 'hidden';
  document.getElementById('backup-main').className = '';
  document.getElementById('backup-url').textContent = '';
  drawBackupQr('');
  setBackupStatus('Starting...');
  startBackupShare();
  clearInterval(backup.timer);
  backup.timer = setInterval(pollBackup, BACKUP_POLL_MS);
  touchSettings();
}
function closeBackup() {
  backup.open = false;                    // first: a cancelled import must not bring the page back up
  cancelBackupImport();
  backup.waiting = [];
  clearInterval(backup.timer); backup.timer = null;
  document.getElementById('backupmodal').className = 'hidden';
  lunaCall('shareStop', {}, function () {});
  if (settings.open) { renderSettings(); touchSettings(); }     // brings the row's description back
}
// What the popup is doing with what the phone sent. The service passes it on, so
// the phone page can say "press OK on the TV", "adding" and, once this is idle
// again, which channels made it.
function backupTvState() {
  if (backup.busy) return 'adding';
  return backup.inbox || backup.waiting.length ? 'asking' : 'idle';
}
// Starts the page, and is called again whenever the list changes: the same token
// keeps the address, and the page and the backup it offers get the new list.
// keepStatus leaves the status line alone when an import's progress or result is on it.
function startBackupShare(keepStatus) {
  if (backup.starting) { backup.stale = true; return; }   // the list moved on mid-call: go again after it
  backup.starting = true; backup.stale = false;
  var snap = backupSnapshot(), tok = backup.token;
  if (!snap) {
    backup.starting = false;
    if (!keepStatus) setBackupStatus('Could not read your profile. Close and reopen to retry.');
    return;
  }
  lunaCall('shareStart', { token: tok, backup: JSON.stringify(snap, null, 1), names: snap.channels,
                           slugs: getFavorites(), state: backupTvState() }, function (err, r) {
    if (!backup.open || backup.token !== tok) return;
    backup.starting = false;
    if (err || !r.addresses || !r.addresses.length) {
      if (!keepStatus) setBackupStatus(err ? 'Could not start the backup page (' + err + ').' : 'The TV is not on a network.');
    } else {
      var url = 'http://' + r.addresses[0] + ':' + r.port + '/' + tok + '/';
      if (url !== backup.url) {
        backup.url = url;
        drawBackupQr(url);
        document.getElementById('backup-url').textContent = url.replace(/^http:\/\//, '');
      }
      if (!keepStatus) setBackupStatus('Waiting for your phone...');
    }
    if (backup.stale) startBackupShare(true);
  });
}
function pollBackup() {
  if (!backup.open) return;
  var token = backup.token;
  // Polled through an import too: that keeps the page up, and the state tells the
  // service to hold back anything new from the phone until the import is over.
  lunaCall('sharePoll', { token: token, state: backupTvState() }, function (err, r) {
    if (!backup.open || token !== backup.token || err) return;
    // the service can be restarted under us; bring the same address back up
    if (!r.running) { startBackupShare(backup.busy || !!backup.importJob); return; }
    if (r.visits && !backup.inbox && !backup.busy && !backup.importJob) setBackupStatus('Phone connected.');
    if (r.inbox) receiveBackupInbox(r.inbox);
  });
}
function showWaitingBackup() {
  while (backup.open && !backup.busy && !backup.inbox && backup.waiting.length) {
    receiveBackupInbox(backup.waiting.shift());
  }
}
function setBackupStatus(t) { document.getElementById('backup-status').textContent = t; }
function drawBackupQr(text) {
  var cv = document.getElementById('backup-qr'), ctx = cv.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  if (!text || typeof qrcode !== 'function') return;
  var qr = qrcode(0, 'M');
  qr.addData(text); qr.make();
  var n = qr.getModuleCount(), quiet = 3;
  var cell = Math.floor(cv.width / (n + quiet * 2)), off = Math.floor((cv.width - cell * n) / 2);
  ctx.fillStyle = '#000';
  for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) {
    if (qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
  }
}

// Normalise what the phone typed into channel slugs: names or kick.com links.
function backupSlugs(list) {
  var out = [];
  (Array.isArray(list) ? list : []).forEach(function (raw) {
    var s = String(raw || '').trim().toLowerCase()
      .replace(/^https?:\/\/(www\.)?kick\.com\//, '').replace(/[\/?#].*$/, '');
    if (s !== '__proto__' && /^[a-z0-9_-]{1,40}$/.test(s) && out.indexOf(s) === -1) out.push(s);
  });
  return out.slice(0, 200);
}
function backupFavsOf(storage) {
  var added = JSON.parse(storage['kicktv.added'] || '[]');
  var removed = JSON.parse(storage['kicktv.removed'] || '[]');
  var favs = SEED_FAVORITES.concat(added).filter(function (s, i, a) {
    return typeof s === 'string' && a.indexOf(s) === i && removed.indexOf(s) === -1;
  });
  return favs;
}
function receiveBackupInbox(inbox) {
  // Poll consumes the service inbox even if a local confirmation just opened.
  if (backup.busy || backup.inbox) { backup.waiting.push(inbox); return; }
  var q, choices;
  if (inbox.kind === 'backup') {
    var d = inbox.data, storage;
    try { storage = BackupRestore.read(d); }
    catch (e) { setBackupStatus('Invalid or unsupported backup. Your channels are unchanged.'); return; }
    inbox.storage = storage;
    var n = backupFavsOf(storage).length;
    if (!n && d.channels && d.channels.length) {
      setBackupStatus('Missing channel data. Your channels are unchanged.'); return;
    }
    if (n) {
      q = 'Restore the backup' + (d.at ? ' from ' + String(d.at).slice(0, 10) : '') + ' with ' + n + ' channel' + (n === 1 ? '' : 's') + '?';
      choices = [{ label: 'Replace everything', act: 'replace' }, { label: 'Add its channels', act: 'merge' }, { label: 'Ignore', act: 'ignore' }];
    } else {
      q = 'Channels on TV: ' + getFavorites().length + '. In backup: 0. Replacing will clear all your channels.';
      choices = [{ label: 'Keep current', act: 'ignore' }, { label: 'Restore empty profile', act: 'replace' }];
    }
  } else {
    var slugs = backupSlugs(inbox.data).filter(function (s) { return !isFavorite(s); });
    if (!slugs.length) { setBackupStatus('Nothing new to add.'); return; }
    inbox.slugs = slugs;
    q = 'Add ' + slugs.length + ' channel' + (slugs.length === 1 ? '' : 's') + ': ' + slugs.slice(0, 6).join(', ') + (slugs.length > 6 ? ', ...' : '') + '?';
    choices = [{ label: 'Add', act: 'names' }, { label: 'Ignore', act: 'ignore' }];
  }
  backup.inbox = inbox; backup.choices = choices; backup.choice = 0;
  document.getElementById('backup-question').textContent = q;
  document.getElementById('backup-main').className = 'hidden';
  document.getElementById('backup-ask').className = '';
  renderBackupChoices();
}
function renderBackupChoices() {
  var box = document.getElementById('backup-choices');
  box.innerHTML = '';
  backup.choices.forEach(function (c, i) {
    var b = document.createElement('div');
    b.className = 'backup-choice' + (i === backup.choice ? ' focused' : '');
    b.setAttribute('data-idx', i);
    b.textContent = c.label;
    box.appendChild(b);
  });
}
function backupChoiceMove(d) {
  var n = backup.choice + d;
  if (n < 0 || n >= backup.choices.length) return;
  backup.choice = n; renderBackupChoices();
}
function backupAskDone(status) {
  backup.inbox = null;
  document.getElementById('backup-ask').className = 'hidden';
  document.getElementById('backup-main').className = '';
  if (status) setBackupStatus(status);
  showWaitingBackup();
}
function backupChoose() {
  var c = backup.choices[backup.choice], inbox = backup.inbox;
  if (!c || !inbox) return;
  if (c.act === 'ignore') { backupAskDone('Ignored. Waiting for your phone...'); return; }
  if (c.act === 'replace') { applyBackupReplace(inbox.storage); return; }
  if (c.act === 'merge') {
    var favs = backupFavsOf(inbox.storage).filter(function (s) { return !isFavorite(s); });
    var pins = JSON.parse(inbox.storage['kicktv.pinned'] || '[]');
    if (!addFavorites(favs, pins)) {
      document.getElementById('backup-question').textContent = 'Could not save. Added 0 channels. Retry?';
      backup.choices = [{ label: 'Retry', act: 'merge' }, { label: 'Cancel', act: 'ignore' }];
      backup.choice = 0; renderBackupChoices(); return;
    }
    backupAskDone('Added ' + favs.length + ' channel' + (favs.length === 1 ? '' : 's') + '.');
    refreshImportedChannels();
    return;
  }
  if (c.act === 'names') addBackupNames(inbox.slugs);
}
function refreshImportedChannels() {
  sortOrder(currentFavoritesWithData());
  saveChannelCache();
  if (state.sidebarOpen) renderSidebar();
  fetchFavorites(function () {
    if (state.sidebarOpen) renderSidebar();
    if (!state.current && !state.vod) showNothing();
  }, false, null, { staleOnly: true });
  if (backup.open) startBackupShare(true);
}
function updateBackupImportButtons() {
  document.getElementById('backup-cancel').className = backup.busy ? 'backup-choice focused' : 'hidden';
  document.getElementById('backup-retry').className = !backup.busy && backup.retryNames.length ? 'backup-choice focused' : 'hidden';
}
function finishBackupImport(job, cancelled) {
  backup.busy = false; backup.inbox = null; job.cancel = null;
  // Uncommitted validations and unstarted names stay in the original order.
  backup.retryNames = job.slugs.filter(function (slug, i) {
    return i >= job.index || job.failed.indexOf(slug) !== -1 || job.batch.indexOf(slug) !== -1;
  });
  setBackupStatus((cancelled ? 'Stopped. ' : '') + 'Added ' + job.added.length + '.' +
    (job.saveFailed ? ' Could not save this batch.' : '') +
    (backup.retryNames.length ? ' Retry ' + backup.retryNames.length + ' remaining.' : '') +
    (job.missing.length ? ' Not found: ' + job.missing.join(', ') + '.' : '') +
    (job.failed.length ? ' Could not check: ' + job.failed.join(', ') + '.' : ''));
  updateBackupImportButtons();
  if (job.saved) refreshImportedChannels();
  showWaitingBackup();
}
function cancelBackupImport() {
  var job = backup.importJob;
  if (!job || !backup.busy) return;
  job.stopped = true;
  if (job.cancel) {
    if (typeof job.cancel === 'function') job.cancel();
    else if (job.cancel.cancel) job.cancel.cancel();
  }
  finishBackupImport(job, true);
}
function retryBackupImport() {
  if (!backup.busy && backup.retryNames.length) addBackupNames(backup.retryNames.slice(), backup.importJob);
}
function saveBackupBatch(job) {
  if (!job.batch.length) return true;
  if (!addFavorites(job.batch, null, job.retryOrder)) { job.saveFailed = true; return false; }
  job.batch.forEach(function (slug) {
    state.channels[slug] = job.validated[slug];
    delete job.validated[slug];
    job.added.push(slug);
  });
  if (job.retryOrder) job.added.sort(function (a, b) { return job.retryOrder.indexOf(a) - job.retryOrder.indexOf(b); });
  job.saved += job.batch.length;
  job.batch = [];
  return true;
}
// Check each name once. A storage failure stops the import so Retry can resume
// at the failed batch without hammering storage or rechecking fresh results.
function addBackupNames(slugs, previous) {
  cancelBackupImport();
  var job = { slugs: backupSlugs(slugs).filter(function (s) { return !isFavorite(s); }), index: 0,
    retryOrder: previous && (previous.retryOrder || previous.slugs),
    added: previous ? previous.added.slice() : [], validated: previous ? previous.validated : Object.create(null),
    batch: [], saved: 0, missing: [], failed: [], stopped: false, cancel: null };
  backup.importJob = job; backup.retryNames = []; backup.busy = true;
  updateBackupImportButtons();
  document.getElementById('backup-ask').className = 'hidden';
  document.getElementById('backup-main').className = '';
  function next() {
    if (job.stopped || backup.importJob !== job || !backup.open) return;
    var end = job.index >= job.slugs.length;
    if ((end || job.batch.length >= BACKUP_BATCH_SIZE) && !saveBackupBatch(job)) {
      finishBackupImport(job, false); return;
    }
    if (end) { finishBackupImport(job, false); return; }
    var slug = job.slugs[job.index], index = job.index, cached = job.validated[slug];
    if (cached && Date.now() - cached.checkedAt < PLAYER_REFRESH_MS) {
      job.batch.push(slug); job.index++; next(); return;
    }
    setBackupStatus('Checking ' + slug + '... (' + (index + 1) + ' of ' + job.slugs.length + '). Added ' + job.added.length + '.');
    var request = serviceGet('/api/v2/channels/' + encodeURIComponent(slug), function (err, data) {
      if (job.stopped || backup.importJob !== job || !backup.open || job.index !== index) return;
      job.cancel = null;
      if (err === 404) job.missing.push(slug);
      else if (err || !data || typeof data !== 'object' || !data.user) job.failed.push(slug);
      else { job.validated[slug] = normalize(slug, data); job.batch.push(slug); }
      job.index++; next();
    }, { priority: 1 });
    if (job.index === index && !job.stopped) job.cancel = request;
  }
  next();
}
function applyBackupReplace(storage) {
  try {
    BackupRestore.queue(storage);
  } catch (e) {
    backupAskDone('Could not restore: ' + (e && e.message || e)); return;
  }
  closeBackup();
  toast('Restarting to restore your backup...');
  // The next boot applies the backup after this page's final progress save.
  setTimeout(function () { location.reload(); }, 800);
}
function backupKey(k) {
  if (backup.busy) { if (k === KEY.BACK || k === KEY.OK) cancelBackupImport(); return; }
  if (!backup.inbox && backup.retryNames.length && k === KEY.OK) { retryBackupImport(); return; }
  if (backup.inbox && !backup.busy) {
    if (k === KEY.LEFT || k === KEY.UP) backupChoiceMove(-1);
    else if (k === KEY.RIGHT || k === KEY.DOWN) backupChoiceMove(1);
    else if (k === KEY.OK) backupChoose();
    else if (k === KEY.BACK) backupAskDone('Ignored. Waiting for your phone...');
    return;
  }
  if (k === KEY.BACK || k === KEY.OK) closeBackup();
}
