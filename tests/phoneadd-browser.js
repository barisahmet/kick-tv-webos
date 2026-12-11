// The TV side of adding channels from the phone: what the popup tells the service
// (and through it the phone page) about its list and about what it is doing.
window.runPhoneaddTests = function (assert) {
  var realApi = serviceGet, realFetch = fetchFavorites, realLuna = lunaCall, calls = [], requests = [];
  lunaCall = function (method, params, cb) { calls.push({ method: method, params: params, cb: cb }); };
  serviceGet = function (path, cb) { requests.push({ slug: path.split('/').pop(), cb: cb }); return { cancel: function () {} }; };
  fetchFavorites = function (cb) { cb(); };
  function last(method) { for (var i = calls.length - 1; i >= 0; i--) if (calls[i].method === method) return calls[i]; return null; }
  function count(method) { return calls.filter(function (c) { return c.method === method; }).length; }
  function status() { return document.getElementById('backup-status').textContent; }
  var up = { ok: true, port: 8764, addresses: ['192.168.1.50'] };
  try {
    openBackup();
    var start = last('shareStart');
    assert(String(start.params.slugs) === 'alpha,beta' && start.params.state === 'idle', 'the phone page is told which channels the TV has');
    start.cb(null, up);
    pollBackup();
    assert(last('sharePoll').params.state === 'idle', 'a popup with nothing to do says so');
    last('sharePoll').cb(null, { ok: true, running: true, visits: 1, inbox: { kind: 'names', data: ['gamma', 'alpha'] } });
    assert(/gamma/.test(document.getElementById('backup-question').textContent), 'names from the phone are asked about on the TV');
    pollBackup();
    assert(last('sharePoll').params.state === 'asking', 'while the question is up the phone is told the TV is asking');
    backupKey(KEY.OK);
    var polls = count('sharePoll'), starts = count('shareStart'), checking = status();
    pollBackup();
    assert(count('sharePoll') === polls + 1 && last('sharePoll').params.state === 'adding', 'an import keeps the page alive and says it is adding');
    last('sharePoll').cb(null, { ok: true, running: false, visits: 0, inbox: null });
    assert(count('shareStart') === starts + 1 && last('shareStart').params.state === 'adding', 'a service restarted mid-import gets the page back');
    last('shareStart').cb(null, up);
    assert(backup.busy && status() === checking, 'without touching the progress line');
    requests[requests.length - 1].cb(null, { slug: 'gamma', user: { username: 'Gamma' }, livestream: null });
    assert(isFavorite('gamma') && !backup.busy, 'the channel is added');
    var done = last('shareStart'), result = status();
    assert(count('shareStart') === starts + 2 && done.params.slugs.indexOf('gamma') !== -1 && done.params.state === 'idle',
      'the phone page gets the new list as soon as the import ends');
    assert(done.params.names.indexOf('Gamma') !== -1 && JSON.parse(JSON.parse(done.params.backup).storage['kicktv.added']).indexOf('gamma') !== -1,
      'and the backup it offers includes the new channel');
    done.cb(null, up);
    assert(/1/.test(result) && status() === result, 'refreshing the page does not wipe the result from the TV');
    pollBackup();
    assert(last('sharePoll').params.state === 'idle', 'and the popup has nothing to do again');
    last('sharePoll').cb(null, { running: true, inbox: { kind: 'names', data: ['queued-a'] } });
    pollBackup();
    last('sharePoll').cb(null, { running: true, inbox: { kind: 'names', data: ['queued-b'] } });
    backupKey(KEY.OK);
    requests[requests.length - 1].cb(null, { user: { username: 'Queued A' } });
    var handoff = last('shareStart');
    assert(handoff.params.slugs.indexOf('queued-a') !== -1 && handoff.params.state === 'asking' &&
      backup.inbox.slugs[0] === 'queued-b', 'shareStart keeps the phone polling between queued A and B');
    handoff.cb(null, up);
    backupKey(KEY.OK);
    requests[requests.length - 1].cb(null, { user: { username: 'Queued B' } });
    assert(last('shareStart').params.slugs.indexOf('queued-b') !== -1 && last('shareStart').params.state === 'idle',
      'shareStart reports idle only after the final submission finishes');
  } finally { closeBackup(); serviceGet = realApi; fetchFavorites = realFetch; lunaCall = realLuna; }
};
