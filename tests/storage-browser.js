// Synthetic localStorage faults and transport. Reopen by dropping the app's
// in-memory caches without replacing the browser fixture's storage backing.
window.runStorageTests = function (assert) {
  var realSave = localStorage.setItem, realGet = apiGet, realService = serviceGet, realLuna = lunaCall;
  var fail = '', requests = [], checks = [], stale = [], silent = false;
  function raw(slug) { return { slug: slug, user: { username: slug }, livestream: null }; }
  function reloadLists() { favoritesMemo = pinnedMemo = null; return getFavorites().join(','); }
  function status() { return document.getElementById('backup-status').textContent; }
  function file(storage) { return { app: 'com.barisahmet.kicktv', v: 1, storage: storage }; }
  function names(prefix, n) {
    var list = [];
    for (var i = 0; i < n; i++) list.push(prefix + i);
    return list;
  }
  localStorage.setItem = function (k, v) {
    if (fail === k) { if (silent) return; throw Error('QuotaExceededError'); }
    realSave(k, v);
  };
  apiGet = function (slug, cb) { stale.push(slug); cb(null, raw(slug)); };
  serviceGet = function (path, cb) {
    var slug = path.split('/').pop();
    checks.push(slug);
    requests.push(function (error) { cb(error || null, raw(slug)); });
  };
  lunaCall = function () {};
  function drain() { while (requests.length) requests.shift()(); }
  try {
    fail = 'kicktv.added';
    setMode('add'); add.zone = 'list'; add.focus = 2;
    addChannelBySlug('gamma');
    assert(!state.channels.gamma && state.mode === 'add' && add.focus === 2 &&
      /retry/i.test(document.getElementById('toast').textContent), 'failed add keeps selection and offers retry');
    silent = true;
    assert(!addFavorite('gamma') && reloadLists() === 'alpha,beta', 'readback catches a silent storage failure');
    silent = false; setMode('player');
    fail = ''; savePinned(['beta', 'alpha']);
    fail = 'kicktv.pinned';
    assert(togglePin('beta') === null && getPinned().join(',') === 'beta,alpha', 'failed unpin preserves cached pin order');
    assert(!removeFavorite('alpha') && reloadLists() === 'alpha,beta' && getPinned().join(',') === 'beta,alpha',
      'second write failure rolls back the channel removal');
    fail = ''; lsSet('kicktv.removed', ['gamma']);
    fail = 'kicktv.removed';
    assert(!addFavorite('gamma') && !/gamma/.test(fixtureStore['kicktv.added']) && reloadLists() === 'alpha,beta',
      're-adding a removed name rolls back if saving the removed list fails');
    fail = '';
    localStorage.setItem('kicktvbak.beforerestore', JSON.stringify(file({ 'kicktv.added': '["previous"]' })));
    openBackup();
    receiveBackupInbox({ kind: 'backup', data: file({ 'kicktv.added': '{broken' }) });
    assert(!backup.inbox && /Invalid/.test(status()) && reloadLists() === 'alpha,beta', 'a corrupt file offers no destructive action');
    assert(BackupRestore.previous().storage['kicktv.added'] === '["previous"]', 'previous profile is kept independently of the next upload');
    receiveBackupInbox({ kind: 'backup', data: file({ 'kicktv.added': '[]' }) });
    assert(/TV: 2.*backup: 0/.test(document.getElementById('backup-question').textContent) &&
      backup.choices[0].act === 'ignore' && backup.choices[1].act === 'replace', 'explicit empty replacement shows both counts and defaults to keep');
    backupKey(KEY.OK);
    assert(!localStorage.getItem('kicktvbak.pendingrestore'), 'safe choice queues no restore');
    receiveBackupInbox({ kind: 'backup', data: file({ 'kicktv.added': '["gamma"]', 'kicktv.pinned': '["gamma"]' }) });
    fail = 'kicktv.pinned'; backupKey(KEY.RIGHT); backupKey(KEY.OK);
    assert(backup.inbox && backup.choices[0].label === 'Retry' && reloadLists() === 'alpha,beta', 'merge rolls back on pin failure and offers retry');
    backupKey(KEY.BACK); fail = '';
    var hundred = names('fresh', 100), writes = fixtureWrites['kicktv.added'];
    state.lastFetch = Date.now(); stale = [];
    addBackupNames(hundred.concat(['fresh8', 'Fresh10', 'alpha'])); drain();
    assert(checks.length === 100 && !stale.length, '100 unique channels need 100 lookups with no fresh refetches');
    assert(fixtureWrites['kicktv.added'] - writes === 10 && reloadLists() === 'alpha,beta,' + hundred.join(',') &&
      /Added 100\./.test(status()), 'ten verified batches persist all names in order and report the saved count');
    var more = names('extra', 25);
    state.channels.beta.checkedAt = Date.now() - PLAYER_REFRESH_MS - 1;
    addBackupNames(more);
    for (var j = 0; j < 10; j++) requests.shift()();
    fail = 'kicktv.added'; drain();
    assert(/Added 10\./.test(status()) && backup.retryNames.length === 15 && !state.channels.extra10 &&
      reloadLists().split(',').length === 112, 'quota stops after the first saved batch and offers only unsaved names');
    assert(stale.join(',') === 'beta', 'only stale details are fetched after import');
    fail = ''; backupKey(KEY.OK); drain();
    assert(checks.length === 125 && /Added 25\./.test(status()) && reloadLists().split(',').length === 127,
      'retry reuses verified names, resumes unsaved work and reports cumulative saves');
    addBackupNames(names('stop', 15));
    for (var k = 0; k < 12; k++) requests.shift()();
    backupKey(KEY.BACK); drain();
    assert(reloadLists().split(',').length === 137 && !state.channels.stop10 && /Stopped. Added 10\./.test(status()) &&
      backup.retryNames.join(',') === 'stop10,stop11,stop12,stop13,stop14', 'cancel discards incomplete batch and ignores late responses');
    var ordered = names('order', 14);
    addBackupNames(ordered);
    requests.shift()('timeout'); requests.shift()(); requests.shift()('timeout'); drain();
    assert(backup.retryNames.join(',') === 'order0,order2', 'lookup failures remain individually retryable across batch boundaries');
    backupKey(KEY.OK); requests.shift()('timeout'); drain();
    assert(backup.retryNames.join(',') === 'order0' && reloadLists().split(',').slice(-13).join(',') === ordered.slice(1).join(','),
      'a partial retry fills the original gap before later successes');
    backupKey(KEY.OK); drain();
    assert(reloadLists().split(',').slice(-14).join(',') === ordered.join(',') && backup.importJob.added.join(',') === ordered.join(','),
      'multiple retries retain the original import order on disk and in the report');

    var offers = ['queued1', 'queued2', 'queued3'];
    lunaCall = function (method, params, cb) {
      if (method === 'sharePoll') cb(null, { running: true, inbox: { kind: 'names', data: [offers.shift()] } });
    };
    receiveBackupInbox({ kind: 'backup', data: BackupRestore.previous() }); pollBackup(); pollBackup();
    assert(backup.inbox.kind === 'backup' && backup.waiting.length === 2, 'phone submissions do not replace an open recovery confirmation');
    backupKey(KEY.BACK);
    assert(backup.inbox.slugs[0] === 'queued1', 'dismissing the existing question reveals the first waiting submission');
    backupKey(KEY.OK); pollBackup(); drain();
    assert(isFavorite('queued1') && backup.inbox.slugs[0] === 'queued2', 'finishing an import reveals the next queued submission');
    backupKey(KEY.BACK);
    assert(backup.inbox.slugs[0] === 'queued3' && !backup.waiting.length, 'a reply arriving during import waits its turn');
    backupKey(KEY.BACK);
    backupKey(KEY.BACK);
    assert(!backup.open && state.mode === 'player', 'Back restores direct player entry');
  } finally {
    if (backup.open) closeBackup();
    localStorage.setItem = realSave; apiGet = realGet; serviceGet = realService; lunaCall = realLuna;
  }
};
