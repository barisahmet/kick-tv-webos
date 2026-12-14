// Isolated desktop fixture runner. Never connects to a configured device or TV.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const cp = require('child_process');
const root = path.resolve(__dirname, '..');
const selected = process.argv.slice(2).filter(a => !a.startsWith('--'));
const suites = selected.length ? selected : ['backup', 'import', 'phoneadd', 'library', 'autoplay', 'flows', 'settingscontrols', 'chatfollow', 'chatevents', 'chatlayout', 'headerfocus', 'details', 'settings', 'qualitycap', 'app', 'hotpaths', 'grid', 'visual', 'livebar', 'delayedok', 'okpriority', 'sleep', 'fixes', 'fixes2', 'vodplayback', 'startup', 'storage', 'catalogue'];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'kick-ui-browser-'));
const artifacts = process.env.TEST_ARTIFACTS_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'kick-ui-results-'));
fs.mkdirSync(artifacts, { recursive: true });
let chrome, ws, nextId = 0;
const pending = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 45000);
    pending.set(id, { resolve, reject, timeout });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let file = path.resolve(root, '.' + url.pathname);
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  try {
    let data = fs.readFileSync(file);
    if (url.pathname === '/app/index.html') {
      data = data.toString().replace('<script src="hls.min.js"></script>', '<script src="/tests/fixture.js"></script>')
        .replace('<script src="favorites.js"></script>', '')
        .replace('</body>', suites.map(s => '<script src="/tests/' + s + '-browser.js"></script>').join('\n') + '</body>');
    } else if (url.pathname === '/app/app.js') {
      // Most suites initialize a small fixture. The startup suite exercises
      // the complete boot function after seeding storage and transport.
      data = data.toString().replace(/\(function boot\(\) \{[\s\S]*$/, boot =>
        'window.fixtureBoot = function () {\n' + boot + '\n};');
    }
    res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'application/javascript' : 'application/json');
    res.end(data);
  } catch (e) { res.writeHead(404).end(); }
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  chrome = cp.spawn(process.env.CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome'), [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-features=MediaRouter',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, '--window-size=1920,1080', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  chrome.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
  chrome.on('error', e => { stderr += e.message; });
  const portFile = path.join(profile, 'DevToolsActivePort');
  // Up to a minute: a cold CI runner has taken more than ten seconds to bring Chrome up.
  for (let i = 0; i < 600 && !fs.existsSync(portFile); i++) await delay(100);
  if (!fs.existsSync(portFile)) throw new Error('Local Chrome did not start: ' + stderr);
  const [port, endpoint] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
  ws = new WebSocket('ws://127.0.0.1:' + port + endpoint);
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timeout);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result);
    } else if (msg.method === 'Fetch.requestPaused') {
      const local = msg.params.request.url.startsWith(origin + '/') || msg.params.request.url.startsWith('data:');
      send(local ? 'Fetch.continueRequest' : 'Fetch.failRequest', local ? { requestId: msg.params.requestId } :
        { requestId: msg.params.requestId, errorReason: 'BlockedByClient' }, msg.sessionId).catch(() => {});
    }
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }, sessionId);
  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  const results = [];
  for (const suite of suites) {
    await send('Page.navigate', { url: origin + '/app/index.html?suite=' + suite }, sessionId);
    let ready = false;
    for (let i = 0; i < 100; i++) {
      ready = await evaluate('document.readyState === "complete" && typeof ChatWindow !== "undefined" && typeof settings !== "undefined"');
      if (ready) break;
      await delay(50);
    }
    if (!ready) throw new Error('Fixture not ready');
    const testName = 'run' + suite[0].toUpperCase() + suite.slice(1) + 'Tests';
    let checks = [], error = null;
    try { checks = await evaluate(`(async function () {
      if (${JSON.stringify(suite)} !== 'startup') fixtureInit();
      var checks = window.fixtureChecks = [];
      function assert(condition, message) { if (!condition) throw new Error(message); checks.push(message); }
      await window[${JSON.stringify(testName)}](assert);
      assert(fixtureErrors.length === 0, 'no uncaught fixture errors: ' + fixtureErrors.join('; '));
      return checks;
    })()`); } catch (e) {
      error = e.message; process.exitCode = 1;
      checks = await evaluate('window.fixtureChecks || []');
    }
    results.push({ suite, checks, error });
    if (error) console.error(suite + ': FAILED: ' + error);
    else console.log(suite + ': ' + checks.length + ' checks passed');
    if (!error && (suite === 'library' || suite === 'autoplay')) await evaluate('setup' + suite[0].toUpperCase() + suite.slice(1) + 'Screenshot()');
    const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(artifacts, suite + '.png'), Buffer.from(shot.data, 'base64'));
    if (suite === 'visual' && !error) {
      for (const mode of ['settings-normal', 'settings-large', 'settings-controls-normal', 'settings-controls-large', 'dim-large', 'chat-large', 'vods-long', 'vods-empty']) {
        await evaluate('setupVisualScreenshot(' + JSON.stringify(mode) + ')');
        const screen = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
        fs.writeFileSync(path.join(artifacts, mode + '.png'), Buffer.from(screen.data, 'base64'));
      }
    }
  }
  fs.writeFileSync(path.join(artifacts, 'results.json'), JSON.stringify(results, null, 2));
  console.log('Local artifacts: ' + artifacts);
})().catch(e => { console.error(e.stack); process.exitCode = 1; }).finally(async () => {
  if (ws) ws.close();
  if (chrome) { chrome.kill(); await delay(300); }
  server.close();
  fs.rmSync(profile, { recursive: true, force: true });
});
