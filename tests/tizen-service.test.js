const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const root = path.join(__dirname, '..');
const wrapperSource = path.join(root, 'platforms/tizen/service/index.js');

// What platforms/tizen/build.sh does for the service: the wrapper with a service.js
// next to it (the real one, or a stand-in).
const staged = [];
test.after(() => { for (const dir of staged) fs.rmSync(dir, { recursive: true, force: true }); });
function stage(serviceSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kicktv-tizen-'));
  staged.push(dir);
  fs.copyFileSync(wrapperSource, path.join(dir, 'index.js'));
  fs.writeFileSync(path.join(dir, 'service.js'), serviceSource);
  return path.join(dir, 'index.js');
}

// The app control the service was launched with, as Tizen hands it over.
let launchKey = '';
global.tizen = { application: { getCurrentApplication: () => ({
  getRequestedAppControl: () => ({ appControl: { data: [{ key: 'key', value: [launchKey] }] } })
}) } };

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the real service.js loads without webos-service and its methods answer over loopback HTTP', async () => {
  const wrapper = require(stage(fs.readFileSync(path.join(root, 'services/com.barisahmet.kicktv.service/service.js'), 'utf8')));
  launchKey = 'FirstKeyFirstKey1234';
  wrapper.onStart();
  await new Promise(resolve => setTimeout(resolve, 50));
  try {
    const ok = await request(8763, 'POST', '/FirstKeyFirstKey1234/status', '{}');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['access-control-allow-origin'], '*');
    const status = JSON.parse(ok.text);
    assert.equal(status.ok, true);
    assert.equal(status.node, process.version);

    assert.equal((await request(8763, 'POST', '/WrongKeyWrongKey1234/status', '{}')).status, 404);
    assert.equal((await request(8763, 'POST', '/FirstKeyFirstKey1234/nosuchmethod', '{}')).status, 404);
    assert.equal((await request(8763, 'POST', '/FirstKeyFirstKey1234/hasOwnProperty', '{}')).status, 404);
    assert.equal((await request(8763, 'GET', '/FirstKeyFirstKey1234/status')).status, 405);
    assert.equal((await request(8763, 'POST', '/FirstKeyFirstKey1234/status', '{not json')).status, 400);

    // a bad payload reaches the method, which says so, as it does over Luna
    const bad = await request(8763, 'POST', '/FirstKeyFirstKey1234/fetch', '{"path":"nope"}');
    assert.deepEqual(JSON.parse(bad.text), { ok: false, error: 'bad path' });

    // The app starts again with a new key: it is relaunched with it, the old one stops working.
    launchKey = 'SecondKeySecondKey12';
    wrapper.onRequest();
    assert.equal((await request(8763, 'POST', '/FirstKeyFirstKey1234/status', '{}')).status, 404);
    assert.equal((await request(8763, 'POST', '/SecondKeySecondKey12/status', '{}')).status, 200);
  } finally {
    wrapper.onExit();
  }
  await assert.rejects(request(8763, 'POST', '/SecondKeySecondKey12/status', '{}'));
});

test('one answer per call, a crash becomes a 500, and an oversized body is refused', async () => {
  const wrapper = require(stage(`
    var handlers = {
      echo: function (m) { m.respond({ ok: true, got: m.payload }); },
      twice: function (m) { m.respond({ ok: true, n: 1 }); m.respond({ ok: true, n: 2 }); },
      later: function (m) { setTimeout(function () { m.respond({ ok: true, late: true }); }, 10); },
      boom: function () { throw Error('kaput'); },
      shareStop: function (m) { m.respond({ ok: true }); }
    };
    module.exports = { handlers: handlers };
  `));
  launchKey = 'StubKeyStubKeyStub12';
  wrapper.onRequest();
  wrapper.onExit();               // this test drives handleRequest on its own server
  const server = http.createServer(wrapper.handleRequest);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const echo = await request(port, 'POST', '/StubKeyStubKeyStub12/echo', JSON.stringify({ a: [1, 'ç'] }));
    assert.deepEqual(JSON.parse(echo.text), { ok: true, got: { a: [1, 'ç'] } });
    const empty = await request(port, 'POST', '/StubKeyStubKeyStub12/echo', '');
    assert.deepEqual(JSON.parse(empty.text), { ok: true, got: {} });
    assert.deepEqual(JSON.parse((await request(port, 'POST', '/StubKeyStubKeyStub12/twice', '{}')).text), { ok: true, n: 1 });
    assert.deepEqual(JSON.parse((await request(port, 'POST', '/StubKeyStubKeyStub12/later', '{}')).text), { ok: true, late: true });
    const boom = await request(port, 'POST', '/StubKeyStubKeyStub12/boom', '{}');
    assert.equal(boom.status, 500);
    assert.deepEqual(JSON.parse(boom.text), { ok: false, error: 'kaput' });
    const big = await request(port, 'POST', '/StubKeyStubKeyStub12/echo', 'x'.repeat(16 * 1024 * 1024 + 1));
    assert.equal(big.status, 413);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
