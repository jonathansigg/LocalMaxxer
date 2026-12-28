'use strict';
const assert = require('node:assert/strict');
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test, beforeEach, afterEach } = require('node:test');
const { controlPath, openControl } = require('../dist/main/control.js');
const { SettingsStore, cleanPrefs, defaultModelsDir, userDataDir } = require('../dist/main/settings.js');

const posix = { skip: process.platform === 'win32' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let dir;
let apps = [];
let links = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmx-test-'));
  Object.assign(process.env, { LMX_PROFILE: path.join(dir, 'profile'), LMX_MODELS: path.join(dir, 'models'), LMX_ENGINE: path.join(__dirname, 'support', 'engine.js'), FAKE_LOG: path.join(dir, 'engine.log') });
  delete process.env.LMX_API_PORT;
  fs.mkdirSync(process.env.LMX_PROFILE);
});

afterEach(async () => {
  for (const l of links.splice(0)) await l.close();
  for (const a of apps.splice(0)) a.child.kill('SIGKILL');
  for (const r of runs()) {
    try {
      process.kill(r.pid, 'SIGKILL');
    } catch {
    }
  }
  await sleep(50);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const file = (name) => path.join(process.env.LMX_PROFILE, name);
const stored = () => JSON.parse(fs.readFileSync(file('settings.json'), 'utf8'));
const runs = (kind) => (fs.existsSync(process.env.FAKE_LOG) ? fs.readFileSync(process.env.FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => !kind || r.args[0] === kind) : []);
const lives = (pid) => {
  try {
    process.kill(pid, 0);
    return !/^\d+ \(.*\) Z/.test(fs.existsSync(`/proc/${pid}/stat`) ? fs.readFileSync(`/proc/${pid}/stat`, 'utf8') : '');
  } catch {
    return false;
  }
};
async function until(what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await what();
    if (r) return r;
    assert.ok(Date.now() < end, 'waited too long');
    await sleep(30);
  }
}

async function link(opts) {
  const l = await openControl(opts);
  links.push(l);
  return l;
}

async function app(env = {}) {
  const child = fork(path.join(__dirname, 'support', 'app.js'), { env: { ...process.env, ...env } });
  let seq = 0;
  const [first] = await once(child, 'message');
  const a = {
    child,
    owned: first.ready,
    do: (what, value) => new Promise((resolve, reject) => {
      const id = ++seq;
      const hear = (m) => {
        if (m.id !== id) return;
        child.off('message', hear);
        if (m.error) reject(new Error(m.error));
        else resolve(m.result);
      };
      child.on('message', hear);
      child.send({ id, what, value });
    }),
    quit: async () => {
      const gone = once(child, 'exit');
      await a.do('quit');
      await gone;
    },
  };
  apps.push(a);
  return a;
}

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
}

function tiny() {
  fs.writeFileSync(file('catalog.json'), JSON.stringify([{ model: 'tiny', id: 'q4', label: 'Tiny', note: '', repo: 'a/b', revision: 'x', dir: 'q4', files: [{ path: 'tiny.gguf', bytes: 10, sha256: 'a'.repeat(64) }] }]));
}

function downloaded(model = 'tiny', dirName = 'q4', name = 'tiny.gguf', sha256 = 'a'.repeat(64)) {
  const at = path.join(process.env.LMX_MODELS, model, dirName);
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, name), '0123456789');
  fs.writeFileSync(path.join(at, 'manifest.json'), JSON.stringify({ repo: 'a/b', revision: 'x', files: [{ file: name, bytes: 10, sha256 }] }));
}

test('folders follow the environment', () => {
  assert.equal(userDataDir(), process.env.LMX_PROFILE);
  assert.equal(defaultModelsDir(false), process.env.LMX_MODELS);
  if (process.platform !== 'linux') return;
  const { XDG_DATA_HOME } = process.env;
  process.env.XDG_DATA_HOME = '/data';
  assert.equal(defaultModelsDir(true), '/data/LocalMaxxer/models');
  if (XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = XDG_DATA_HOME;
});

test('settings are replaced in one step and keep keys this version does not know', () => {
  fs.writeFileSync(file('settings.json'), JSON.stringify({ later: { a: 1 }, maxSpeed: false }));
  const s = new SettingsStore(() => file('settings.json'), { modelsDir: () => '/m', agentWorkspace: () => '/w' });
  s.load();
  const inode = fs.statSync(file('settings.json')).ino;
  s.patch({ modelsDir: '/models' });
  assert.deepEqual(stored(), { later: { a: 1 }, maxSpeed: false, modelsDir: '/models' });
  assert.notEqual(fs.statSync(file('settings.json')).ino, inode);
  assert.match(fs.readFileSync(file('settings.json'), 'utf8'), /^ {2}"modelsDir": "\/models"/m);
  assert.deepEqual(fs.readdirSync(process.env.LMX_PROFILE), ['settings.json']);
});

test('a damaged settings file is kept as a copy', async () => {
  fs.writeFileSync(file('settings.json'), '{"modelsDir": "/precious", ');
  const l = await link();
  await l.run('settings.list', {});
  assert.equal(fs.readdirSync(process.env.LMX_PROFILE).length, 1);
  await l.run('settings.set', { key: 'maxSpeed', value: 'off' });
  assert.equal(stored().maxSpeed, false);
  const copy = fs.readdirSync(process.env.LMX_PROFILE).find((n) => n.startsWith('settings.damaged-'));
  assert.equal(fs.readFileSync(file(copy), 'utf8'), '{"modelsDir": "/precious", ');
});

test('only shared preferences are taken from the window', () => {
  assert.deepEqual(cleanPrefs({ model: 'a', 'variant.a': 'b', permMode: 'bypass', chats: [], context: 5, theme: 'light', micId: 'x' }), { model: 'a', 'variant.a': 'b', theme: 'light' });
});

test('settings are checked, stored and reset without the app', async () => {
  const l = await link();
  assert.equal(l.app, false);
  assert.equal((await l.run('settings.set', { key: 'context', value: '65536' })).value, 65536);
  assert.equal((await l.run('settings.set', { key: 'localApiPort', value: 9000 })).value, 9000);
  await l.run('settings.set', { key: 'effort', value: 'high' });
  assert.deepEqual(stored(), { prefs: { context: 65536, effort: 'high', thinking: true }, localApiPort: 9000 });
  assert.equal((await l.run('settings.reset', { key: 'context' })).value, 32768);
  assert.equal(stored().prefs.context, 32768);
  await l.run('settings.reset', { key: 'localApiPort' });
  assert.equal('localApiPort' in stored(), false);
  await assert.rejects(l.run('settings.set', { key: 'context', value: 5 }), /context must be one of 4096/);
  await assert.rejects(l.run('settings.set', { key: 'permMode', value: 'bypass' }), /no setting called "permMode"/);
  await assert.rejects(l.run('settings.set', { key: 'modelsDir', value: '/no/such/folder' }), /no folder/);
  await assert.rejects(l.run('models.use', { model: 'nope' }), /no model called "nope"/);
  assert.equal(fs.existsSync(controlPath(process.env.LMX_PROFILE)), false);
});

test('two processes change settings at the same time without loss', async () => {
  const start = (...args) => {
    const p = spawn(process.execPath, [path.join(__dirname, 'support', 'change.js'), ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
    return once(p, 'exit');
  };
  const codes = await Promise.all([start('a', '20'), start('b', '20'), start('a', '20'), start('b', '20')]);
  assert.deepEqual(codes.map((c) => c[0]), [0, 0, 0, 0]);
  assert.deepEqual(stored().prefs, { idleMins: 60, theme: 'light', voiceLang: 'de', videoSound: 'off', effort: 'high', thinking: true });
});

test('a change through the running app survives a later save of the app', async () => {
  const a = await app();
  assert.equal(a.owned, true);
  const l = await link();
  assert.equal(l.app, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(controlPath(process.env.LMX_PROFILE)).mode & 0o777, 0o600);
  await l.run('settings.set', { key: 'agentSearch', value: 'brave' });
  await l.run('settings.set', { key: 'theme', value: 'light' });
  assert.deepEqual((await a.do('told')).map((m) => m.type), ['settings', 'prefs']);
  await a.do('patch', { agentBrowser: 'visible', prefs: { idleMins: 5 } });
  assert.deepEqual(stored(), { agentSearch: 'brave', prefs: { theme: 'light', idleMins: 5 }, agentBrowser: 'visible' });
  assert.deepEqual(await a.do('data'), stored());
  assert.equal((await l.run('status', {})).app, true);
  await a.do('busy', 'Busy now.');
  await assert.rejects(l.run('settings.set', { key: 'maxSpeed', value: false }), /Busy now/);
  await a.quit();
  await until(() => !l.app);
  await l.run('settings.set', { key: 'theme', value: 'dark' });
  assert.equal(l.app, false);
  assert.equal(stored().prefs.theme, 'dark');
});

test('an open link notices that the app has started', async () => {
  const l = await link();
  await l.run('settings.set', { key: 'theme', value: 'light' });
  const a = await app();
  assert.equal((await a.do('data')).prefs.theme, 'light');
  await l.run('settings.set', { key: 'theme', value: 'dark' });
  assert.equal(l.app, true);
  assert.equal((await a.do('data')).prefs.theme, 'dark');
});

test('a socket left by a crash does not block anyone', posix, async () => {
  const a = await app();
  a.child.kill('SIGKILL');
  await once(a.child, 'exit');
  assert.equal(fs.existsSync(controlPath(process.env.LMX_PROFILE)), true);
  const some = await Promise.all([link(), link(), link()]);
  await Promise.all(some.map((l, i) => l.run('settings.set', { key: ['theme', 'voiceLang', 'idleMins'][i], value: ['light', 'de', 5][i] })));
  assert.deepEqual(stored().prefs, { theme: 'light', voiceLang: 'de', idleMins: 5 });
  assert.equal((await app()).owned, true);
});

test('a second command waits, and the app starts even if one holds on', posix, async () => {
  const sock = controlPath(process.env.LMX_PROFILE);
  const other = net.createServer((s) => s.write('{"localmaxxer":1,"app":false}\n')).listen(sock);
  await once(other, 'listening');
  const l = await link({ waitMs: 200 });
  await assert.rejects(l.run('settings.set', { key: 'theme', value: 'light' }), /Another lmx command/);
  const a = await app({ APP_WAIT: '200' });
  assert.equal(a.owned, false);
  other.close();
  await until(() => a.do('late'));
  await until(async () => (await link()).app);
});

test('a deep folder gets a short socket path', posix, () => {
  const deep = controlPath(path.join(dir, 'x'.repeat(120)));
  assert.ok(Buffer.byteLength(deep) < 100 && deep.startsWith(os.tmpdir()), deep);
});

test('requests that are not valid are refused', async () => {
  await app();
  const talk = async (text) => {
    const s = net.connect(controlPath(process.env.LMX_PROFILE));
    let got = '';
    s.on('data', (d) => (got += d));
    s.on('error', () => {});
    await once(s, 'connect');
    s.write(text);
    await until(() => got.trim().split('\n').length > 1);
    s.destroy();
    return JSON.parse(got.trim().split('\n')[1]);
  };
  assert.match((await talk('{"id":1,"op":"wipe","args":{}}\n')).error, /does not know the request "wipe"/);
  assert.match((await talk('{"id":1,"op":"constructor","args":{}}\n')).error, /does not know/);
  assert.match((await talk('{"id":1,"op":"settings.set","args":{"key":"theme","value":{}}}\n')).error, /"value" is not valid/);
  assert.match((await talk('{"id":1,"op":"settings.set","args":{"key":"theme"}}\n')).error, /needs "value"/);
  assert.match((await talk('{"id":1,"op":"status","args":{"x":1}}\n')).error, /does not take "x"/);
  assert.match((await talk('{"id":1,"op":"api.start","args":{"port":70000}}\n')).error, /port must be/);
  assert.match((await talk('nonsense\n')).error, /not valid JSON/);
  assert.match((await talk('null\n')).error, /not a request/);
  assert.match((await talk('x'.repeat(70_000))).error, /too long/);
  assert.equal((await talk('{"id":7,"op":"status","args":{}}\n')).id, 7);
});

test('a download that lmx starts is followed, taken over and never started twice', posix, async () => {
  tiny();
  const l = await link();
  const s = await l.run('download.start', { model: 'tiny', variant: 'q4' });
  assert.ok(['checking', 'downloading'].includes(s.status), s.status);
  assert.equal(runs('download')[0].node, null);
  await until(async () => (await l.watch('tiny', 'q4')).status === 'downloading');
  const second = await link();
  await second.run('download.start', { model: 'tiny', variant: 'q4' });
  assert.equal((await second.run('status', {})).downloads.length, 1);
  await assert.rejects(second.run('settings.set', { key: 'modelsDir', value: dir }), /Pause downloads/);
  const a = await app();
  await until(async () => (await a.do('downloads')).find((d) => d.model === 'tiny').status === 'downloading');
  await l.run('download.start', { model: 'tiny', variant: 'q4' });
  assert.equal((await l.watch('tiny', 'q4')).status, 'downloading');
  await a.quit();
  assert.equal(runs('download').length, 1);
  const { pid } = runs('download')[0];
  assert.equal(lives(pid), true);
  await l.run('download.pause', { model: 'tiny', variant: 'q4' });
  await until(() => !lives(pid));
  assert.equal(fs.existsSync(file('downloader/tiny__q4.json')), false);
  await assert.rejects(l.run('download.pause', { model: 'tiny', variant: 'q4' }), /not being downloaded/);
  await assert.rejects(l.run('download.start', { model: 'tiny', variant: 'q9' }), /no version called "q9". It has: q4/);
});

test('models can be chosen and removed without the app', async () => {
  tiny();
  const l = await link();
  await assert.rejects(l.run('models.use', { model: 'tiny' }), /not downloaded yet/);
  downloaded();
  const row = await l.run('models.use', { model: 'tiny' });
  assert.deepEqual([row.model, row.variant, row.active, row.status], ['tiny', 'q4', true, 'done']);
  assert.deepEqual(stored().prefs, { model: 'tiny', 'variant.tiny': 'q4' });
  const st = await l.run('status', {});
  assert.deepEqual([st.model, st.variant], ['tiny', 'q4']);
  await l.run('models.remove', { model: 'tiny' });
  assert.equal(fs.existsSync(path.join(process.env.LMX_MODELS, 'tiny')), false);
  await assert.rejects(l.run('models.remove', { model: 'whisper' }), /is not on this computer/);
});

test('the API runs without the app, once, and can be stopped', posix, async () => {
  const port = await freePort();
  const l = await link();
  const on = await l.run('api.start', { port, context: 8192, idleMins: 0 });
  assert.deepEqual(on, { state: 'on', error: null, url: `http://127.0.0.1:${port}/v1`, note: null, port, owner: 'lmx', model: null });
  assert.equal(fs.existsSync(controlPath(process.env.LMX_PROFILE)), false);
  const [run] = runs('api');
  assert.deepEqual(run.args, ['api', '--port', String(port), '--context', '8192', '--idle-mins', '0']);
  assert.equal(run.models, process.env.LMX_MODELS);
  const other = await link();
  assert.equal((await other.run('api.start', {})).port, port);
  await assert.rejects(other.run('api.start', { port: port + 1 }), /already runs at .* with another port/);
  assert.equal(runs('api').length, 1);
  assert.equal((await other.run('status', {})).api.owner, 'lmx');
  assert.equal((await other.run('api.stop', {})).state, 'off');
  assert.equal(lives(run.pid), false);
  assert.equal(fs.existsSync(file('api.json')), false);
});

test('a taken port gives a clear error', posix, async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  try {
    const l = await link();
    await assert.rejects(l.run('api.start', { port }), new RegExp(`Port ${port} is in use by another program.*--port`));
    assert.equal(fs.existsSync(file('api.json')), false);
    const a = await app();
    await assert.rejects(l.run('api.start', { port }), new RegExp(`Port ${port} is in use`));
    assert.equal(fs.existsSync(file('settings.json')) && stored().localApi === true, false);
    await a.do('patch', { localApiPort: port });
    const moved = await a.do('switchApi', true);
    assert.equal(moved.state, 'on');
    assert.match(moved.note, new RegExp(`^Port ${port} is in use by another program, so the API runs on port`));
    assert.equal(moved.url, `http://127.0.0.1:${stored().localApiPort}/v1`);
    assert.notEqual(stored().localApiPort, port);
  } finally {
    s.close();
  }
});

test('the app takes over the API server of lmx, and its switch stops it', posix, async () => {
  const port = await freePort();
  const l = await link();
  await l.run('api.start', { port });
  const { pid } = runs('api')[0];
  const a = await app();
  const seen = await a.do('api');
  assert.deepEqual([seen.state, seen.url, seen.running.alone], ['on', `http://127.0.0.1:${port}/v1`, true]);
  await a.quit();
  assert.equal(lives(pid), true);
  const b = await app();
  assert.equal((await b.do('switchApi', true)).state, 'on');
  assert.equal(runs('api').length, 1);
  assert.equal((await b.do('switchApi', false)).state, 'off');
  await until(() => !lives(pid));
  const started = await l.run('api.start', { port });
  assert.deepEqual([started.owner, started.port, stored().localApi], ['app', port, true]);
  assert.ok(runs('api').at(-1).args.includes('--parent-pid'));
  assert.equal((await l.run('api.stop', {})).state, 'off');
  assert.equal(stored().localApi, false);
});

test('a reused pid is never stopped', posix, async () => {
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(file('api.json'), JSON.stringify({ pid: bystander.pid, port: 8787, mark: '1 lmx-engine api --port 8787' }));
    const l = await link();
    assert.equal((await l.run('status', {})).api.state, 'off');
    await l.run('api.stop', {});
    assert.equal(lives(bystander.pid), true);
    assert.equal(fs.existsSync(file('api.json')), false);
  } finally {
    bystander.kill('SIGKILL');
  }
});
