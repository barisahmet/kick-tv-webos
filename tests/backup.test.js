const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
function harness(store = new Map()) {
  let fail = () => false;
  const storage = {
    get length() { return store.size; }, key(i) { return Array.from(store.keys())[i]; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { if (fail('set', k, String(v))) throw Error('QuotaExceededError'); store.set(k, String(v)); },
    removeItem(k) { if (fail('remove', k)) throw Error('Storage unavailable'); store.delete(k); }
  };
  const h = { localStorage: storage, Date }; vm.createContext(h);
  const file = path.join(root, 'app/storage-restore.js');
  if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), h);
  return { h, store, storage, fail(fn) { fail = fn; } };
}
const original = { 'kicktv.added': '["original"]', 'kicktv.settings': '{"dim":true}', 'kicktv.vodprogress': '{"version":1,"items":{"old:1":{"position":100}}}' };
const incoming = { 'kicktv.added': '["imported"]', 'kicktv.settings': '{"dim":false}', 'kicktv.vodprogress': '{"version":1,"items":{"new:2":{"position":500}}}' };
function profile(store) { return Object.fromEntries([...store].filter(([k]) => k.startsWith('kicktv.'))); }
test('restore is staged until a new boot, so old pagehide writers cannot overwrite imported progress', () => {
  const a = harness(new Map(Object.entries(original)));
  a.h.BackupRestore.queue(incoming);
  assert.deepEqual(profile(a.store), original);
  a.storage.setItem('kicktv.vodprogress', '{"version":1,"items":{"old:1":{"position":200}}}');
  const b = harness(a.store);
  assert.equal(b.h.BackupRestore.recover().status, 'restored');
  assert.deepEqual(profile(b.store), incoming);
  assert.equal(b.h.BackupRestore.recover().status, 'none');
});
test('quota failure while staging or preparing recovery never changes active channels', () => {
  for (const key of ['kicktvbak.pendingrestore', 'kicktvbak.beforerestore']) {
    const a = harness(new Map(Object.entries(original)));
    a.fail((op, k) => op === 'set' && k === key);
    if (key.endsWith('pendingrestore')) assert.throws(() => a.h.BackupRestore.queue(incoming));
    else { a.h.BackupRestore.queue(incoming); assert.equal(a.h.BackupRestore.recover().status, 'rolledback'); }
    assert.deepEqual(profile(a.store), original);
  }
});
test('a write failure after removal rolls the entire profile back, including pins and progress', () => {
  const a = harness(new Map(Object.entries(original)));
  a.h.BackupRestore.queue(incoming);
  a.fail((op, k, value) => op === 'set' && k === 'kicktv.settings' && value === incoming[k]);
  assert.equal(a.h.BackupRestore.recover().status, 'rolledback');
  assert.deepEqual(profile(a.store), original);
  assert.equal(a.h.BackupRestore.recover().status, 'none');
});
test('interrupted apply and interrupted rollback recover before any app settings load', () => {
  for (const phase of ['applying', 'rollback']) {
    const a = harness(new Map([
      ['kicktv.added', '["partial"]'],
      ['kicktvbak.beforerestore', JSON.stringify({ app: 'com.barisahmet.kicktv', v: 1, storage: original })],
      ['kicktvbak.pendingrestore', JSON.stringify({ version: 1, phase, next: incoming })]
    ]));
    a.fail((op, k) => op === 'set' && k === 'kicktv.added');
    assert.equal(a.h.BackupRestore.recover().ok, false);
    assert(a.store.has('kicktvbak.pendingrestore'));
    const b = harness(a.store);
    assert.equal(b.h.BackupRestore.recover().status, 'rolledback');
    assert.deepEqual(profile(b.store), original);
  }
});
test('invalid restore data is refused and unrelated storage is preserved', () => {
  const a = harness(new Map(Object.entries(original).concat([['other-app', 'keep'], ['kicktv.channelcache', 'cache']])));
  for (const bad of [null, [], { 'kicktv.added': [] }]) assert.throws(() => a.h.BackupRestore.queue(bad));
  a.h.BackupRestore.queue(Object.assign({}, incoming, { 'other-app': 'replace', 'kicktv.channelcache': 'bad' }));
  assert.equal(a.h.BackupRestore.recover().ok, true);
  assert.equal(a.store.get('other-app'), 'keep');
  assert.equal(a.store.get('kicktv.channelcache'), 'cache');
});
test('pending restore cannot be replaced and damaged recovery records block startup', () => {
  const a = harness(); a.h.BackupRestore.queue(incoming);
  assert.throws(() => a.h.BackupRestore.queue(original));
  a.store.set('kicktvbak.pendingrestore', '{broken');
  assert.equal(a.h.BackupRestore.recover().ok, false);
  assert.equal(a.store.get('kicktvbak.pendingrestore'), '{broken');
});

test('failed recovery blocks boot and background refresh before they read partial data', () => {
  const callbacks = {}, calls = [], node = {};
  const h = {
    BackupRestore: { recover: () => ({ ok: false }) },
    document: { addEventListener: (name, fn) => { callbacks[name] = fn; }, getElementById: () => node },
    window: { addEventListener: (name, fn) => { callbacks[name] = fn; } },
    showState: () => {}, setMode: () => calls.push('mode'), loadSettings: () => calls.push('settings'),
    fetchFavorites: () => calls.push('fetch')
  };
  vm.createContext(h); vm.runInContext(fs.readFileSync(path.join(root, 'app/app.js'), 'utf8'), h);
  callbacks.visibilitychange(); callbacks.online();
  assert.deepEqual(calls, []);
  assert.match(node.textContent, /Restart/);
});

test('reject malformed profiles before staging and preserve the last recovery snapshot', () => {
  const a = harness(new Map(Object.entries(original)));
  a.h.BackupRestore.queue(incoming);
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  const before = [...a.store];
  for (const [key, value] of Object.entries({
    added: '{bad', pinned: '["abc", false]', removed: '["invalid slug"]', settings: '{"dim":"no"}',
    recent: '[{"slug":"ok","t":"never"}]', pinnedcats: '[null]', blockedcats: '[5]',
    vodprogress: '{"version":1,"items":[]}', chatprefs: '[]'
  })) {
    assert.throws(() => a.h.BackupRestore.queue({ ...original, ['kicktv.' + key]: value }));
    assert.deepEqual([...a.store], before);
  }
  const file = { v: 1, app: 'com.barisahmet.kicktv', storage: original };
  for (const v of [undefined, 0, '1', 2]) assert.throws(() => a.h.BackupRestore.read({ ...file, v }));
  assert.throws(() => a.h.BackupRestore.read({ ...file, storage: {}, channels: ['lost'] }));
  assert.deepEqual([...a.store], before);
  const previous = a.h.BackupRestore.previous();
  a.h.BackupRestore.queue(previous.storage);
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  assert.deepEqual(profile(a.store), original);
  assert.equal(a.h.BackupRestore.previous().storage['kicktv.added'], incoming['kicktv.added']);
});

test('older v1 single-language backups and explicit empty profiles can still be restored', () => {
  const a = harness(new Map(Object.entries(original)));
  for (const file of [
    { storage: { 'kicktv.added': '["legacy"]', 'kicktv.browselang': 'Turkish', 'kicktv.settings': '{"chat":true}' } },
    { storage: { 'kicktv.added': '[]' } },
    { storage: {}, channels: [] }
  ]) {
    const storage = a.h.BackupRestore.read({ app: 'com.barisahmet.kicktv', v: 1, ...file });
    a.h.BackupRestore.queue(storage);
    assert.equal(a.h.BackupRestore.recover().status, 'restored');
    assert.deepEqual(profile(a.store), file.storage);
  }
});

const pendingKey = 'kicktvbak.pendingrestore', beforeKey = 'kicktvbak.beforerestore';
function recoveryFixture() {
  const source = JSON.stringify({ app: 'com.barisahmet.kicktv', v: 1, storage: incoming });
  return harness(new Map([...Object.entries(original), [beforeKey, source]]));
}
test('restoring the previous profile survives a crash at every storage write boundary', () => {
  const a = recoveryFixture(), source = a.store.get(beforeKey), boundaries = [];
  a.h.BackupRestore.queue(a.h.BackupRestore.previous().storage);
  a.fail(() => { boundaries.push(new Map(a.store)); return false; });
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  assert.deepEqual(profile(a.store), incoming);
  assert.equal(a.h.BackupRestore.previous().storage['kicktv.added'], original['kicktv.added']);
  const phases = new Set();
  for (const state of boundaries) {
    const phase = JSON.parse(state.get(pendingKey)).phase;
    phases.add(phase);
    if (phase !== 'publishing') assert.equal(state.get(beforeKey), source);
    const b = harness(state), result = b.h.BackupRestore.recover();
    assert.equal(result.ok, true);
    const rolledBack = phase === 'replacing';
    assert.deepEqual(profile(state), rolledBack ? original : incoming);
    assert.deepEqual(JSON.parse(state.get(beforeKey)).storage, rolledBack ? incoming : original);
    assert.equal(b.h.BackupRestore.recover().status, 'none');
  }
  assert.deepEqual([...phases], ['pending', 'replacing', 'publishing']);
});

test('failed recovery writes retain the source and can be retried', () => {
  for (const key of [pendingKey, 'kicktv.settings', beforeKey]) {
    const a = recoveryFixture(), source = a.store.get(beforeKey);
    a.h.BackupRestore.queue(a.h.BackupRestore.previous().storage);
    a.fail((op, k, v) => op === 'set' && k === key && (k !== 'kicktv.settings' || v === incoming[k]));
    assert.equal(a.h.BackupRestore.recover().status, 'rolledback');
    assert.deepEqual(profile(a.store), original);
    assert.equal(a.store.get(beforeKey), source);
    const b = harness(a.store);
    b.h.BackupRestore.queue(b.h.BackupRestore.previous().storage);
    assert.equal(b.h.BackupRestore.recover().status, 'restored');
    assert.deepEqual(profile(a.store), incoming);
  }
});

test('an older pending restore with an invalid payload cannot block boot or rotate recovery data', () => {
  const a = recoveryFixture(), before = [...a.store];
  for (const next of [null, { 'kicktv.added': '{broken' }, { 'kicktv.removed': '[null]' }, { 'kicktv.settings': '[]' }]) {
    a.store.set(pendingKey, JSON.stringify({ version: 1, phase: 'pending', next }));
    assert.equal(a.h.BackupRestore.recover().status, 'rolledback');
    assert.deepEqual([...a.store], before);
    assert.equal(a.h.BackupRestore.recover().status, 'none');
  }
});

test('quality restores accept saved Auto caps and reject malformed limits', () => {
  const a = recoveryFixture();
  for (const value of ['auto', '720', 'auto:720']) {
    const storage = { ...incoming, 'kicktv.quality': value };
    a.h.BackupRestore.queue(a.h.BackupRestore.read({ app: 'com.barisahmet.kicktv', v: 1, storage }));
    assert.equal(a.h.BackupRestore.recover().status, 'restored');
    assert.equal(a.store.get('kicktv.quality'), value);
  }
  for (const bad of ['auto:', 'auto:0', 'auto:-1', 'auto:720p', 'auto:999999']) {
    assert.throws(() => a.h.BackupRestore.queue({ ...incoming, 'kicktv.quality': bad }));
  }
});

test('bitrate-only quality and watchtime survive file, restore and recovery round trips', () => {
  const storage = { ...incoming, 'kicktv.quality': '0', 'kicktv.watchtime': '{"imported":{"s":30,"t":1000000}}' };
  const a = recoveryFixture();
  const read = a.h.BackupRestore.read({ app: 'com.barisahmet.kicktv', v: 1, storage });
  a.h.BackupRestore.queue(read);
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  assert.deepEqual(profile(a.store), storage);
  a.h.BackupRestore.queue(original);
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  a.h.BackupRestore.queue(a.h.BackupRestore.previous().storage);
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  assert.deepEqual(profile(a.store), storage);
  for (const bad of ['null', '[]', 'bad', '{"name":null}', '{"name":[]}', '{"bad slug":{"s":5,"t":7}}',
    '{"name":{"s":"5","t":7}}', '{"name":{"s":5,"t":-1}}', '{"name":{"s":5}}']) {
    assert.throws(() => a.h.BackupRestore.queue({ ...storage, 'kicktv.watchtime': bad }));
    assert.deepEqual(profile(a.store), storage);
  }
});

test('recording keys and live marks survive restore, including early progress formats', () => {
  const a = recoveryFixture();
  const storage = { ...incoming, 'kicktv.vodprogress': JSON.stringify({ version: 1, items: {
    'alpha:123': { position: 120 },
    'stream-1:2026-12-01 11:22:33|240000': { position: 0, duration: 240, watched: true },
    'stream-1:2026-12-01T11:22:33.000Z|': { position: 30, dismissed: true, updated: 3 },
    'stream-2:|120000': { position: 60 },
    'stream_3:https://fixture.invalid/a.m3u8?id=1': { position: 12.5, duration: 0 }
  } }), 'kicktv.livemarks': JSON.stringify({ version: 1, items: {
    alpha: { sessionStartedAt: '2026-12-01 11:22:33', leftAtMs: 1800000000000, offsetSec: 240, updated: 1800000000000 },
    beta: { sessionStartedAt: '2026-12-01T11:22:33Z', leftAtMs: 1800000000000, offsetSec: 240, watchedSec: 20, updated: 1800000000000 }
  } }) };
  a.h.BackupRestore.queue(storage);
  assert.equal(a.h.BackupRestore.recover().status, 'restored');
  assert.deepEqual(profile(a.store), storage);
});

test('invalid recording data cannot replace active progress or the undo snapshot', () => {
  const a = recoveryFixture(), before = [...a.store];
  function reject(key, id, entry) {
    const raw = JSON.stringify({ version: 1, items: { [id]: entry } }).replace('"overflow"', '1e999');
    const storage = { ...incoming, ['kicktv.' + key]: raw };
    assert.throws(() => a.h.BackupRestore.queue(storage), /Invalid backup data/, raw);
    assert.deepEqual([...a.store], before);
  }
  for (const id of ['missing', 'bad slug:123', ':123', 'alpha:', 'alpha:  ', 'alpha:bad id', 'alpha:|'])
    reject('vodprogress', id, { position: 42 });
  for (const entry of [{}, { position: 'bad', duration: -1 }, { position: -1 }, { position: null },
    { position: 42, duration: -1 }, { position: 42, updated: 'overflow' }, { position: 42, watched: 'false' },
    { position: 42, dismissed: 1 }, { position: 42, title: {} }]) reject('vodprogress', 'alpha:123', entry);
  const mark = { sessionStartedAt: '2026-12-01 11:22:33', leftAtMs: 1800000000000, offsetSec: 240, watchedSec: 20, updated: 1800000000000 };
  reject('livemarks', 'alpha:123', mark);
  for (const bad of [{ sessionStartedAt: 'bad' }, { offsetSec: -2 }, { leftAtMs: null }, { watchedSec: '60' }, { updated: 'overflow' }])
    reject('livemarks', 'alpha', { ...mark, ...bad });
});
