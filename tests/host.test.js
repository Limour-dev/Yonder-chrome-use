import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeDecoder, nativeFrame } from '../src/protocol.js';

const extension = 'abcd'.repeat(8);
const origin = `chrome-extension://${extension}/`;

function sandbox(t) {
  const home = mkdtempSync('/tmp/ycu-');
  const env = { HOME: home, PATH: '/nonexistent' };
  const directory = join(home, '.ycu');
  const socket = join(directory, 'chrome.sock');
  const children = new Set();
  t.after(async () => {
    for (const child of children) {
      child.kill('SIGKILL');
      await child.exited;
    }
    rmSync(home, { recursive: true, force: true });
  });
  // Simulate installing just the skill in an unrelated CommonJS project.
  const skill = join(home, 'test project', '.agents', 'skills', 'chrome-use');
  writeFileSync(join(home, 'package.json'), '{"type":"commonjs"}');
  cpSync('skills/chrome-use', skill, { recursive: true, verbatimSymlinks: true });
  symlinkSync(process.execPath, join(home, 'node'));
  symlinkSync(join(skill, 'ycu'), join(home, 'ycu'));
  const scripts = join(skill, 'scripts');
  function start(exe = process.execPath, args = [join(scripts, 'host.js')]) {
    const child = spawn(exe, args, { env, cwd: home });
    children.add(child);
    child.exited = once(child, 'close').then(([code]) => {
      children.delete(child);
      return code;
    });
    child.frames = [];
    child.stdout.on('data', nativeDecoder(frame => child.frames.push(frame)));
    return child;
  }
  function register(id) {
    return spawnSync(process.execPath, [join(scripts, 'register.js'), id], { env, cwd: home, timeout: 3000 });
  }
  async function cli(...args) {
    const child = spawn('ycu', args, { env: { ...env, PATH: home }, cwd: home, timeout: 4000 });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let out = '';
    let err = '';
    child.stdout.on('data', b => { out += b; });
    child.stderr.on('data', b => { err += b; });
    const [code] = await once(child, 'close');
    return { code, out, err };
  }
  async function call(id, timeoutMs = 2000) {
    const client = createConnection(socket);
    client.setEncoding('utf8');
    client.write(JSON.stringify({ v: 1, id, action: 'tabs', params: {}, timeoutMs }) + '\n');
    let text = '';
    for await (const chunk of client) text += chunk;
    return JSON.parse(text);
  }
  return { home, skill, directory, socket, start, register, cli, call };
}

async function waitFor(check) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Timed out: ${check}`);
}

test('registration resolves the per-user Chrome location and socket byte budget for each platform', t => {
  const { home, skill } = sandbox(t);
  const scripts = join(skill, 'scripts');
  function register(platform, userHome) {
    // Only emulate platform selection, not kernel locking or socket behavior.
    const script = `Object.defineProperty(process, 'platform', { value: '${platform}' }); await import('./register.js');`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script, 'register.js', extension], {
      env: { HOME: userHome, CHROME_CONFIG_HOME: join(home, 'custom'), XDG_CONFIG_HOME: join(home, 'xdg') },
      cwd: scripts, timeout: 3000, encoding: 'utf8',
    });
  }
  const userHome = join(home, "Mac user's 目录");
  const file = 'NativeMessagingHosts/com.yonder.chrome.json';
  const mac = join(userHome, 'Library/Application Support/Google/Chrome', file);
  const linux = join(home, 'custom/google-chrome', file);
  assert.equal(register('darwin', userHome).status, 0);
  const manifest = JSON.parse(readFileSync(mac, 'utf8'));
  assert.equal(manifest.path, join(userHome, '.ycu/chrome-host'));
  assert.deepEqual(manifest.allowed_origins, [origin]);
  assert.equal(existsSync(linux), false);
  const boundary = userHome + 'x'.repeat(103 - Buffer.byteLength(join(userHome, '.ycu/chrome.sock')));
  assert.equal(register('darwin', boundary).status, 0);
  assert.match(register('darwin', boundary + 'x').stderr, /Unix socket path too long/);
  assert.equal(register('linux', boundary + 'xxxx').status, 0);
  assert.equal(existsSync(linux), true);
  assert.match(register('linux', boundary + 'xxxxx').stderr, /Unix socket path too long/);
  assert.equal(register('win32', userHome).status, 2);
});

test('standalone skill pins origin and executable; CLI and host route worker results out of order', async t => {
  const { home, skill, directory, socket, start, register, cli } = sandbox(t);
  const assets = join(skill, 'assets/extension');
  const { background } = JSON.parse(readFileSync(join(assets, 'manifest.json'), 'utf8'));
  for (const file of [background.service_worker, 'content/index.js', 'content/semantic.js']) {
    assert.ok(lstatSync(join(assets, file)).isFile());
  }
  const { handle } = await import(join(assets, 'browser.js'));
  assert.equal(register('*').status, 2);
  assert.equal(register(extension).status, 0);
  const chrome = process.platform === 'darwin' ? 'Library/Application Support/Google/Chrome' : '.config/google-chrome';
  const path = join(home, chrome, 'NativeMessagingHosts/com.yonder.chrome.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(manifest.allowed_origins, [origin]);
  assert.equal(manifest.type, 'stdio');
  assert.equal((await start(manifest.path, ['wrong']).exited), 1);
  const host = start(manifest.path, [origin]);
  await waitFor(() => existsSync(socket));
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.equal(lstatSync(socket).mode & 0o777, 0o600);
  const status = cli('status', '--json');
  const tabs = cli('tabs');
  await waitFor(() => host.frames.length === 2);
  const api = {
    runtime: { getManifest: () => ({ version: '1.0', host_permissions: ['https://*/*'] }) },
    permissions: { contains: async () => true },
    tabs: { query: async () => [{ id: 7, active: true, title: '你好\n🌎', url: 'https://example.org/?token=secret' }] },
  };
  const frames = [];
  for (const req of [...host.frames].reverse()) frames.push(nativeFrame(await handle(req, api)));
  host.stdin.write(Buffer.concat(frames));
  const result = await status;
  assert.equal(result.code, 0);
  assert.equal(result.err, '');
  assert.deepEqual(JSON.parse(result.out).data, { extensionVersion: '1.0', siteAccess: true });
  assert.deepEqual(await tabs, { code: 0, err: '', out: '* 7 "你好\\n🌎" https://example.org/\n' });
  host.stdin.end();
  assert.equal(await host.exited, 0);
  assert.equal(host.frames.length, 2);
  assert.equal(existsSync(socket), false);
});

test('CLI errors return one JSON object, correct exit code and no implicit launch', async t => {
  const { cli, directory } = sandbox(t);
  for (const [args, code, error] of [[['status'], 1, 'NOT_CONNECTED'], [['tabs', '--tab', '1'], 2, 'INVALID_REQUEST'],
    [['eval'], 2, 'INVALID_REQUEST'], [['tabs', '--json'], 2, 'INVALID_REQUEST']]) {
    const result = await cli(...args, '--json');
    assert.equal(result.code, code);
    assert.equal(result.err, '');
    assert.equal(JSON.parse(result.out).error.code, error);
  }
  assert.equal(existsSync(directory), false);
});

test('help and specific usage errors are local and never include supplied values', async t => {
  const { cli, directory } = sandbox(t);
  const help = await cli('--help');
  assert.equal(help.code, 0);
  assert.match(help.out, /ycu status.*ycu read.*--cursor/s);
  assert.deepEqual(await cli('help'), help);
  assert.equal(JSON.parse((await cli('help', '--json')).out).data.markdown, help.out.trim());
  for (const [args, message] of [
    [['read', '--tab', '7', '--cursor', 'secret', '--limit', '10'], /--cursor.*不能.*--limit/],
    [['read', '--tab', '7', '--frames', '--cursor', 'secret'], /--cursor.*--frames/],
    [['find', '--name', 'secret'], /缺少 --tab/],
    [['find', '--tab', '7', '--name'], /--name 缺少/],
    [['find', '--tab', '7', '--exact'], /--exact 缺少 --name/],
    [['wait', '--tab', '7', '--text', 'secret', '--ready'], /冲突.*--text.*--ready/],
    [['press', '--tab', '7', '@s7:e1'], /缺少位置参数 KEY/],
    [['tabs', '--secret'], /未知选项/],
  ]) {
    const result = await cli('--json', ...args);
    assert.equal(result.code, 2);
    assert.equal(result.err, '');
    assert.doesNotMatch(result.out, /secret/);
    assert.match(JSON.parse(result.out).error.message, message);
  }
  assert.equal(existsSync(directory), false);
});

test('status compares the bundled manifest and tabs explains a missing active page', async t => {
  const { cli, socket, skill, start } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const manifest = join(skill, 'assets/extension/manifest.json');
  const { version } = JSON.parse(readFileSync(manifest));
  async function render(action, data) {
    const result = cli(action);
    await waitFor(() => host.frames.length === 1);
    const req = host.frames.shift();
    assert.equal(req.action, action);
    host.stdin.write(nativeFrame({ v: 1, id: req.id, ok: true, data }));
    const { code, out } = await result;
    assert.equal(code, 0);
    return out;
  }
  const current = { extensionVersion: version, siteAccess: true };
  assert.match(await render('status', current), /版本一致/);
  const old = await render('status', { extensionVersion: '1.0.0', siteAccess: false });
  assert.match(old, /版本不匹配.*1\.0\.0.*重新加载.*未授权/);
  assert.ok(old.includes(`本地 ${version}`));
  unlinkSync(manifest);
  assert.match(await render('status', current), /本地版本未知/);
  const tab = { tab: 8, active: false, title: '后台', url: 'https://example.org/' };
  assert.match(await render('tabs', { tabs: [tab] }), /^- 8 .*\n.*无可用的 HTTP\(S\) 活动页/);
  assert.match(await render('tabs', { tabs: [] }), /没有可用.*\n.*活动页/);
});

test('stable CLI v1 preserves literal values, timeout bounds, JSON fields and exit codes', async t => {
  const { start, socket, cli } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const created = Date.now();
  const fill = cli('--json', 'fill', '--tab', '0', '@s7:e1', '--', '--json');
  await waitFor(() => host.frames.length === 1);
  const { id, deadlineMs } = host.frames[0];
  assert.deepEqual(host.frames[0], { v: 1, id, action: 'fill', tab: 0, params: { ref: '@s7:e1', text: '--json' },
    timeoutMs: 15000, deadlineMs });
  assert.ok(deadlineMs >= created + 15000 && deadlineMs <= Date.now() + 15000);
  const reply = { v: 1, id, ok: true, data: { tab: 0, matched: true } };
  host.stdin.write(nativeFrame(reply));
  const result = await fill;
  assert.equal(result.code, 0);
  assert.equal(result.err, '');
  assert.deepEqual(JSON.parse(result.out), reply);
  const waiting = cli('wait', '--tab', '2147483647', '--ready', '--timeout', '60s', '--json');
  await waitFor(() => host.frames.length === 2);
  const wait = host.frames[1];
  assert.equal(wait.timeoutMs, 60000);
  host.stdin.write(nativeFrame({ v: 1, id: wait.id, ok: false, error: { code: 'INVALID_REQUEST', message: '' } }));
  await waitFor(() => host.frames.length === 3);
  const probe = host.frames[2];
  assert.equal(probe.action, 'status');
  assert.notEqual(probe.id, wait.id);
  assert.ok(probe.timeoutMs <= 1000 && probe.deadlineMs <= wait.deadlineMs);
  host.stdin.write(nativeFrame({ v: 1, id: probe.id, ok: true, data: { extensionVersion: '1.0.0', siteAccess: true } }));
  const rejected = await waiting;
  assert.equal(rejected.code, 1); // A remote rejection is not a CLI usage error.
  const failure = JSON.parse(rejected.out);
  assert.equal(failure.id, wait.id);
  assert.equal(failure.error.code, 'INVALID_REQUEST');
  assert.match(failure.error.message, /版本不匹配.*1\.0\.0.*重新加载.*ycu doctor/);
  for (const args of [['tabs', '--timeout', '1s'], ['read', '--tab', '2147483648'],
    ['wait', '--tab', '0', '--ready', '--timeout', '60001ms']]) {
    const invalid = await cli('--json', ...args);
    assert.equal(invalid.code, 2);
    assert.equal(JSON.parse(invalid.out).error.code, 'INVALID_REQUEST');
  }
  assert.equal(host.frames.length, 3);
});

test('doctor preserves local findings offline, never repairs or executes files', async t => {
  const { home, directory, socket, cli, register } = sandbox(t);
  const offline = await cli('doctor', '--json');
  assert.equal(offline.code, 1);
  assert.equal(offline.err, '');
  const { data, error } = JSON.parse(offline.out);
  assert.equal(error.code, 'NOT_CONNECTED');
  assert.equal(data.checks.registration, 'error');
  assert.equal(data.checks.siteAccess, 'unknown');
  assert.equal(data.checks.userScripts, 'unknown');
  assert.equal(existsSync(directory), false);
  assert.equal((await cli('doctor', '--tab', '42')).code, 2);
  assert.equal(register(extension).status, 0);
  const launcher = join(directory, 'chrome-host');
  writeFileSync(launcher, '#!/bin/sh\necho private > ran\n');
  symlinkSync(launcher, socket);
  const report = await cli('doctor');
  assert.equal(report.code, 1);
  assert.match(report.out, /Native Host .*正常/);
  assert.match(report.out, /启动器.*异常/);
  assert.match(report.out, /chrome.sock.*异常/);
  assert.match(report.out, /后台截图.*无法探测/);
  assert.doesNotMatch(report.out, /private/);
  assert.equal(existsSync(join(home, 'ran')), false);
  assert.ok(lstatSync(socket).isSymbolicLink());
  assert.match(readFileSync(launcher, 'utf8'), /private/);
});

test('doctor distinguishes optional capabilities, revoked access, wrong registration and legacy status', async t => {
  const { skill, start, register, socket, cli } = sandbox(t);
  assert.equal(register(extension).status, 0);
  const host = start();
  await waitFor(() => existsSync(socket));
  const version = JSON.parse(readFileSync(join(skill, 'assets/extension/manifest.json'))).version;
  const data = { extensionId: extension, extensionVersion: version, siteAccess: true,
    userScripts: null, visibleScreenshot: true, backgroundScreenshot: false };
  async function respond(index, body) {
    await waitFor(() => host.frames.length === index + 1);
    const { id } = host.frames[index];
    host.stdin.write(nativeFrame({ v: 1, id, ...body }));
  }
  const healthy = cli('doctor', '--json');
  await respond(0, { ok: true, data });
  const result = await healthy;
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out).data.checks, {
    node: 'ok', registration: 'ok', launcher: 'ok', directory: 'ok', socket: 'ok', connection: 'ok', version: 'ok',
    siteAccess: 'ok', userScripts: 'unknown', visibleScreenshot: 'ok', backgroundScreenshot: 'disabled',
  });
  const denied = cli('doctor', '--json');
  await respond(1, { ok: true, data: { ...data, extensionId: 'p'.repeat(32), siteAccess: false } });
  const report = JSON.parse((await denied).out);
  assert.equal(report.error.code, 'DOCTOR_FAILED');
  assert.equal(report.data.checks.registration, 'error');
  assert.equal(report.data.checks.siteAccess, 'error');
  const legacy = cli('doctor', '--json');
  await respond(2, { ok: false, error: { code: 'INVALID_REQUEST', message: 'old' } });
  await respond(3, { ok: true, data: { extensionVersion: '0.12.0', siteAccess: true } });
  const older = JSON.parse((await legacy).out);
  assert.equal(older.id, host.frames[2].id);
  assert.equal(host.frames[3].action, 'status');
  assert.equal(host.frames[3].deadlineMs, host.frames[2].deadlineMs);
  assert.equal(older.data.checks.version, 'error');
  assert.equal(older.data.checks.connection, 'ok');
  assert.equal(older.data.checks.visibleScreenshot, 'unknown');

  const missingCapture = cli('doctor');
  await respond(4, { ok: true, data: { ...data, visibleScreenshot: false } });
  const captureReport = await missingCapture;
  assert.equal(captureReport.code, 1);
  assert.match(captureReport.out, /活动页截图：异常/);
  assert.match(captureReport.out, /后台截图（可选）：未启用/);
});

test('Host and CLI each replace foreign error copy before emitting JSON or text', async t => {
  const { start, socket, call, cli, skill } = sandbox(t);
  const path = join(skill, 'assets/extension/protocol.js');
  const local = '目标标签页不存在。';
  const foreign = 'foreign\n\x1b[2J';
  const host = start();
  await waitFor(() => existsSync(socket));
  const pending = call('missing');
  const reply = id => nativeFrame({ v: 1, id, ok: false, error: { code: 'TAB_GONE', message: foreign } });
  await waitFor(() => host.frames.length === 1);
  host.stdin.write(reply('missing'));
  assert.deepEqual((await pending).error, { code: 'TAB_GONE', message: local });

  // Simulate a CLI upgrade while the Host still has its original messages loaded.
  writeFileSync(path, readFileSync(path, 'utf8').replace(local, '本地提示'));
  const json = cli('tabs', '--json');
  await waitFor(() => host.frames.length === 2);
  host.stdin.write(reply(host.frames[1].id));
  assert.deepEqual(JSON.parse((await json).out).error, { code: 'TAB_GONE', message: '本地提示' });
  const text = cli('tabs');
  await waitFor(() => host.frames.length === 3);
  host.stdin.write(reply(host.frames[2].id));
  assert.deepEqual(await text, { code: 1, out: '', err: 'TAB_GONE: 本地提示\n' });
});

test('Host preserves a shortened deadline and never forwards an expired write', { timeout: 4000 }, async t => {
  const { start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  async function send(id, deadlineMs) {
    const client = createConnection(socket);
    client.write(JSON.stringify({ v: 1, id, action: 'reload', tab: 1, params: {}, timeoutMs: 15000, deadlineMs }) + '\n');
    let text = '';
    for await (const chunk of client) text += chunk;
    return JSON.parse(text);
  }
  assert.equal((await send('expired', Date.now() - 1)).error.code, 'TIMEOUT');
  const deadline = Date.now() + 300;
  const pending = send('sent', deadline);
  await waitFor(() => host.frames.length === 1);
  assert.equal(host.frames[0].id, 'sent');
  assert.equal(host.frames[0].deadlineMs, deadline);
  assert.equal((await pending).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(host.frames.length, 1);
});

test('a write buffered while Host is suspended cannot run after CLI timeout', async t => {
  const { start, socket, home, cli, call } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const path = join(home, 'task.js');
  writeFileSync(path, 'return true;');
  host.kill('SIGSTOP');
  const result = await cli('run', '--tab', '7', path, '--timeout', '300ms', '--json');
  assert.equal(JSON.parse(result.out).error.code, 'OUTCOME_UNKNOWN');
  host.kill('SIGCONT');
  const ping = call('resumed');
  await waitFor(() => host.frames.some(req => req.id === 'resumed'));
  host.stdin.write(nativeFrame({ v: 1, id: 'resumed', ok: true, data: { tabs: [] } }));
  assert.ok((await ping).ok);
  assert.deepEqual(host.frames.map(req => req.action), ['tabs']);
});

test('duplicate IDs, invalid responses, timeouts, late replies and native EOF do not replay requests', async t => {
  const { start, socket, call } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const first = call('same');
  await waitFor(() => host.frames.length === 1);
  assert.ok(host.frames[0].deadlineMs <= Date.now() + 2000); // legacy duration-only request
  assert.equal((await call('same')).error.code, 'INVALID_REQUEST');
  host.stdin.write(nativeFrame({ v: 1, id: 'same', ok: true, data: { tabs: 4 } }));
  assert.equal((await first).error.code, 'INVALID_RESPONSE');
  assert.equal((await call('late', 50)).error.code, 'TIMEOUT');
  host.stdin.write(nativeFrame({ v: 1, id: 'late', ok: true, data: { tabs: [] } }));
  assert.equal((await call('late')).error.code, 'INVALID_REQUEST');
  const waiting = call('pending');
  await waitFor(() => host.frames.length === 3);
  host.stdin.end();
  assert.equal((await waiting).error.code, 'NOT_CONNECTED');
  assert.equal(await host.exited, 0);
  assert.deepEqual(host.frames.map(req => req.id), ['same', 'late', 'pending']);
});

test('malformed native framing closes the port and releases the socket', async t => {
  const { start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  host.stdin.write(Buffer.alloc(4, 255));
  assert.equal(await host.exited, 1);
  assert.equal(existsSync(socket), false);
});

test('macOS startup lock excludes a second host and releases on process death',
  { skip: process.platform !== 'darwin', timeout: 10000 }, async t => {
    const { start, directory, socket } = sandbox(t);
    mkdirSync(directory, { mode: 0o700 });
    const lock = join(directory, 'startup.lock');
    symlinkSync('missing', lock);
    assert.equal(await start().exited, 1);
    assert.ok(lstatSync(lock).isSymbolicLink());
    unlinkSync(lock);
    const holder = start(process.execPath, ['-e', `
      const fs = require('node:fs');
      fs.openSync(process.argv[1], fs.constants.O_CREAT | fs.constants.O_RDWR | 0x20, 0o600);
      process.stderr.write('locked');
      process.stdin.resume();
    `, lock]);
    await once(holder.stderr, 'data');
    assert.equal(await start().exited, 1);
    assert.equal(existsSync(socket), false);
    holder.kill('SIGKILL');
    await holder.exited;
    const host = start();
    await waitFor(() => existsSync(socket));
    host.stdin.end();
    assert.equal(await host.exited, 0);
    assert.equal(existsSync(socket), false);
    assert.equal(lstatSync(lock).mode & 0o777, 0o600);
  });

test('live socket survives competing host, stale socket is reclaimed, replacement survives exit', async t => {
  const { start, socket } = sandbox(t);
  const first = start();
  await waitFor(() => existsSync(socket));
  const original = lstatSync(socket);
  assert.equal(await start().exited, 1);
  assert.equal(lstatSync(socket).ino, original.ino);
  first.kill('SIGKILL');
  await first.exited;
  assert.ok(lstatSync(socket).isSocket());
  const second = start();
  await waitFor(() => {
    const current = lstatSync(socket, { throwIfNoEntry: false });
    return current && current.ctimeMs !== original.ctimeMs;
  });
  unlinkSync(socket);
  writeFileSync(socket, 'replacement');
  second.stdin.end();
  assert.equal(await second.exited, 0);
  assert.equal(readFileSync(socket, 'utf8'), 'replacement');
});

test('unsafe directories, symlinks and non-socket files are not removed', async t => {
  const { start, directory, socket } = sandbox(t);
  mkdirSync(directory);
  chmodSync(directory, 0o755);
  assert.equal(await start().exited, 1);
  chmodSync(directory, 0o700);
  symlinkSync('missing-target', socket);
  assert.equal(await start().exited, 1);
  assert.ok(lstatSync(socket).isSymbolicLink());
  unlinkSync(socket);
  writeFileSync(socket, 'keep');
  assert.equal(await start().exited, 1);
  assert.equal(readFileSync(socket, 'utf8'), 'keep');
});

test('open --wait creates once, shares the deadline and keeps the ID even if wait loses its reply', async t => {
  const { start, socket, cli } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const url = 'https://example.org/?secret';
  const respond = (id, data) => host.stdin.write(nativeFrame({ v: 1, id, ok: true, data }));
  const plain = cli('open', url);
  await waitFor(() => host.frames.length === 1);
  respond(host.frames.shift().id, { tab: 41 });
  assert.deepEqual(await plain, { code: 0, out: '后台标签页 41\n', err: '' });
  for (const mode of ['ready', 'error', 'timeout']) {
    const pending = cli('open', url, '--wait', '--timeout', '600ms', ...(mode === 'error' ? [] : ['--json']));
    await waitFor(() => host.frames.length === 1);
    const open = host.frames.shift();
    assert.equal(open.action, 'open');
    assert.deepEqual(open.params, { url });
    assert.equal(open.timeoutMs, 600);
    respond(open.id, { tab: 42 });
    await waitFor(() => host.frames.length === 1);
    const wait = host.frames.shift();
    assert.notEqual(wait.id, open.id);
    assert.deepEqual(wait, { ...open, id: wait.id, action: 'wait', tab: 42, params: { ready: true } });
    const data = { tab: 42, condition: 'ready', elapsedMs: 5 };
    if (mode === 'ready') respond(wait.id, data);
    if (mode === 'error') host.stdin.write(nativeFrame({ v: 1, id: wait.id, ok: false, error: { code: 'TAB_GONE', message: 'secret' } }));
    const { out, err, code } = await pending;
    assert.equal(code, mode === 'ready' ? 0 : 1);
    assert.doesNotMatch(out + err, /secret/);
    if (mode === 'ready') assert.deepEqual(JSON.parse(out), { v: 1, id: open.id, ok: true, data });
    if (mode === 'error') assert.match(err, /^TAB_GONE: 后台标签页 42/);
    if (mode === 'timeout') {
      assert.equal(JSON.parse(out).error.tab, 42);
      assert.equal(JSON.parse(out).error.code, 'TIMEOUT');
    }
    assert.equal(host.frames.length, 0);
  }
  const lost = cli('open', url, '--wait', '--json');
  await waitFor(() => host.frames.length === 1);
  host.stdin.end();
  const { error } = JSON.parse((await lost).out);
  assert.equal(error.code, 'OUTCOME_UNKNOWN');
  assert.equal(error.tab, undefined);
  assert.deepEqual(host.frames.map(r => r.action), ['open']);
});

test('foreground open labels creation and wait results; activate requires a confirmed reply', async t => {
  const { start, socket, cli } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const url = 'https://example.org/';
  const respond = (id, data) => host.stdin.write(nativeFrame({ v: 1, id, ok: true, data }));
  for (const mode of ['plain', 'ready', 'failed']) {
    const pending = cli('open', url, '--active', ...(mode === 'plain' ? [] : ['--wait']));
    await waitFor(() => host.frames.length === 1);
    const open = host.frames.shift();
    assert.deepEqual(open.params, { url, active: true });
    respond(open.id, { tab: 42 });
    if (mode !== 'plain') {
      await waitFor(() => host.frames.length === 1);
      const wait = host.frames.shift();
      assert.deepEqual(wait, { ...open, id: wait.id, action: 'wait', tab: 42, params: { ready: true } });
      if (mode === 'ready') respond(wait.id, { tab: 42, condition: 'ready', elapsedMs: 5 });
      else host.stdin.write(nativeFrame({ v: 1, id: wait.id, ok: false, error: { code: 'TIMEOUT', message: '' } }));
    }
    const { code, out, err } = await pending;
    assert.equal(code, mode === 'failed' ? 1 : 0);
    if (mode === 'failed') assert.match(err, /^TIMEOUT: 前台标签页 42 已创建/);
    else assert.equal(out, mode === 'ready' ? '前台标签页 42 · ready 已满足 · 5 ms\n' : '前台标签页 42\n');
  }
  const selected = cli('activate', '--tab', '41');
  await waitFor(() => host.frames.length === 1);
  const activate = host.frames.shift();
  assert.equal(activate.action, 'activate');
  assert.equal(activate.tab, 41);
  assert.deepEqual(activate.params, {});
  respond(activate.id, { tab: 41, active: true });
  assert.match((await selected).out, /标签页 41 .*激活/);
  const lost = cli('activate', '--tab', '42', '--json');
  await waitFor(() => host.frames.length === 1);
  host.stdin.end();
  assert.equal(JSON.parse((await lost).out).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(host.frames.length, 1);
});

test('batch limits concurrency and preserves ordered successes alongside timeouts and wrong-tab replies', async t => {
  const { start, socket, cli } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const pending = cli('batch', 'find', '--tabs', '8,6,4,2,0', '--text', '标题', '--timeout', '800ms', '--json');
  await waitFor(() => host.frames.length >= 4);
  await delay(40);
  assert.equal(host.frames.length, 4);
  function respond(tab, returned = tab) {
    const { id } = host.frames.find(r => r.tab === tab);
    host.stdin.write(nativeFrame({ v: 1, id, ok: true, data: { tab: returned, markdown: `标题 ${tab}`, truncated: false } }));
  }
  respond(2);
  await waitFor(() => host.frames.length === 5);
  assert.equal(new Set(host.frames.map(r => r.deadlineMs)).size, 1);
  assert.equal(new Set(host.frames.map(r => r.id)).size, 5);
  for (const req of host.frames) {
    assert.equal(req.action, 'find');
    assert.deepEqual(req.params, { text: '标题' });
  }
  respond(0);
  respond(4, 6);
  respond(6);
  const { out, err, code } = await pending;
  assert.equal(code, 1);
  assert.equal(err, '');
  const result = JSON.parse(out);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TIMEOUT');
  assert.deepEqual(result.data.results.map(item => [item.tab, item.ok ? item.data.markdown : item.error.code]),
    [[8, 'TIMEOUT'], [6, '标题 6'], [4, 'INVALID_RESPONSE'], [2, '标题 2'], [0, '标题 0']]);
});

test('batch caps UTF-8 output without cutting a result or dropping later small pages', async t => {
  const { start, socket, cli } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  for (const json of [true, false]) {
    const pending = cli('batch', 'read', '--tabs', '1,2,3,4', ...(json ? ['--json'] : []));
    await waitFor(() => host.frames.length === 4);
    for (const { id, tab } of host.frames.splice(0).reverse()) {
      const markdown = tab === 4 ? '末页' : '文'.repeat(120000);
      host.stdin.write(nativeFrame({ v: 1, id, ok: true, data: { tab, markdown, truncated: false } }));
    }
    const { out, code } = await pending;
    assert.equal(code, 1);
    assert.ok(Buffer.byteLength(out) <= 900 * 1024);
    if (json) {
      const { results } = JSON.parse(out).data;
      assert.deepEqual(results.map(r => r.ok ? r.data.markdown.length : r.error.code), [120000, 120000, 'TOO_LARGE', 2]);
    } else {
      assert.match(out, /^## 标签页 1\n文+\n\n## 标签页 2\n文+\n\n## 标签页 3\nTOO_LARGE: .*\n\n## 标签页 4\n末页\n$/);
    }
  }
});

test('CLI rejects ambiguous page arguments before connecting and redacts invalid input', async t => {
  const { cli } = sandbox(t);
  for (const args of [['read'], ['snapshot', '--tab', '-1'], ['wait', '--tab', '2', '--text', 'secret', '--ready'],
    ['wait', '--tab', '2', '--ready', '--timeout', '61s'], ['read', '--tab', '2', '--tab', '3'],
    ['open', 'https://example.org/', '--timeout', '2s'], ['open', 'https://example.org/', '--wait', '--ready'],
    ['open', 'https://example.org/', '--active', '--active'], ['read', '--tab', '2', '--active'],
    ['activate'], ['activate', '--tab', '2', '--active'], ['activate', '--tab', '2', '--wait'],
    ['activate', '--tab', '2', '3'], ['batch', 'activate', '--tabs', '1,2'],
    ['wait', '--tab', '2', '--wait', '--ready'], ['read', '--tabs', '1,2'], ['batch', 'read', '--tab', '2'],
    ['batch', 'read', '--tabs', '1,2', '--tab', '2'], ['batch', 'read', '--tabs', '2,02'], ['batch', 'read', '--tabs', '2'],
    ['batch', 'read', '--tabs', '1,2,'], ['batch', 'read', '--tabs', '1,2147483648'],
    ['batch', 'read', '--tabs', Array.from({ length: 17 }, (_, i) => i).join(',')],
    ['batch', 'read', '--tabs', '1,2', '--cursor', 'c' + 'a'.repeat(32)], ['batch', 'find', '--tabs', '1,2'],
    ['batch', 'read', '--tabs', '1,2', 'close'], ['batch', 'run', '--tabs', '1,2', 'secret.js'],
    ['batch', 'close', '--tabs', '1,2'], ['batch', 'click', '--tabs', '1,2', '@s7:e1'],
    ['batch', 'screenshot', '--tabs', '1,2', 'secret.png'], ['batch', 'open', '--tabs', '1,2', 'https://example.org/'],
    ['find', '--tab', '2', '--exact'], ['find', '--tab', '2', '--text', 'secret', '--context', '1e1'],
    ['find', '--tab', '2', '--role', 'button', '--text', 'secret'], ['wait', '--tab', '2', '--gone'],
    ['wait', '--tab', '2', '--stable', '500'], ['wait', '--tab', '2', '--stable', '0ms'],
    ['wait', '--tab', '2', '--url-path', '/x?q=secret'], ['wait', '--tab', '2', '--stable', '1s', '--ready'],
    ['snapshot', '--tab', '2', '--scope', 'main,body'], ['find', '--tab', '2', '--name', 'secret', '--name', 'x'],
    ['close'], ['reload', '--tab', '2', '-i'], ['back', '--tab', '2', '3'],
    ['read', '--tab', '2', '--limit', '1e3'], ['read', '--tab', '2', '--cursor', 'secret'],
    ['read', '--tab', '2', '--frames', '--cursor', 'c' + 'a'.repeat(32)], ['snapshot', '--tab', '2', '--frames'],
    ['read', '--tab', '2', '--limit', '5', '--cursor', 'c' + 'e'.repeat(32)], ['snapshot', '--tab', '2', '--limit', '10'],
    ['screenshot', '--tab', '7'], ['screenshot', 'secret.png'], ['screenshot', '--tab', '7', 'secret.gif'],
    ['screenshot', '--tab', '7', '-i', 'secret.png'], ['screenshot', '--tab', '7', 'secret.png', 'secret.jpg'],
    ['run', '--tab', '7'], ['run', 'secret'], ['run', '--tab', '7', 'secret', '-i'], ['run', '--tab', '7', 'a', 'b'],
    ['scroll', '--tab', '2'], ['scroll', '--tab', '2', 'left'], ['diff', '--tab', '2', '-i'],
    ['scroll', '--tab', '2', '--ref', '@s7:e1', 'down'], ['scroll', '--tab', '2', '--ref', 'secret'],
    ['press', '--tab', '2', '@s7:e1', 'Tab'], ['press', '--tab', '2', '@s7:e1'], ['hover', '--tab', '2', 'button'],
    ['batch', 'hover', '--tabs', '2,3', '@s7:e1'], ['batch', 'press', '--tabs', '2,3', '@s7:e1', 'Enter'],
    ['click', '--tab', '2', 'button'], ['fill', '--tab', '2', 'secret'], ['open', 'file:///secret']]) {
    const result = await cli(...args, '--json');
    assert.equal(result.code, 2);
    assert.equal(JSON.parse(result.out).error.code, 'INVALID_REQUEST');
    assert.doesNotMatch(result.err + result.out, /secret/);
  }
});

test('active screenshots work by default and only background capture toggles debugger', t => {
  const { skill } = sandbox(t);
  const manifest = join(skill, 'assets/extension/manifest.json');
  const toggle = mode => spawnSync(process.execPath, [join(skill, 'scripts/screenshot-permission.js'), mode]);
  const original = readFileSync(manifest, 'utf8');
  assert.equal(toggle('invalid').status, 2);
  assert.equal(readFileSync(manifest, 'utf8'), original);
  const expected = JSON.parse(original);
  assert.ok(!expected.permissions.includes('debugger'));
  assert.deepEqual(expected.host_permissions, ['<all_urls>']);
  for (const mode of ['off', 'background', 'background', 'off']) {
    assert.equal(toggle(mode).status, 0);
    const permissions = mode === 'background' ? [...expected.permissions, 'debugger'] : expected.permissions;
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), { ...expected, permissions });
  }
  assert.equal(readFileSync(manifest, 'utf8'), original);
});

test('screenshot keeps paths local, rejects invalid images and creates only new private files', async t => {
  const { cli, home, start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const bytes = Buffer.from(image, 'base64');
  async function shot(path, payload, json = true) {
    const pending = cli('screenshot', '--tab', '7', path, ...(json ? ['--json'] : []));
    await waitFor(() => host.frames.length === 1);
    const req = host.frames.shift();
    assert.deepEqual(req, { v: 1, id: req.id, action: 'screenshot', tab: 7, params: { format: 'png' },
      timeoutMs: 15000, deadlineMs: req.deadlineMs });
    host.stdin.write(nativeFrame({ v: 1, id: req.id, ok: true, data: { tab: 7, image: payload } }));
    const { out, err, code } = await pending;
    assert.equal(err, '');
    assert.doesNotMatch(out, /iVBOR/);
    if (!json) return out;
    const result = JSON.parse(out);
    assert.equal(code, result.ok ? 0 : 1);
    return result;
  }
  const path = join(home, '后台 图.png');
  assert.equal((await shot(path, image.slice(0, -4))).error.code, 'INVALID_RESPONSE');
  assert.equal(existsSync(path), false);
  assert.deepEqual((await shot(path, image)).data, { tab: 7, path, format: 'png', bytes: bytes.length });
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  writeFileSync(path, 'keep');
  const link = join(home, 'link.png');
  symlinkSync(path, link);
  for (const file of [path, link]) assert.equal((await shot(file, image)).error.code, 'SCREENSHOT_FILE_ERROR');
  assert.equal(readFileSync(path, 'utf8'), 'keep');
  assert.match(await shot('new.PNG', image, false), /截图已保存到 "new.PNG"/);
  host.stdin.end();
  assert.equal(await host.exited, 0);
});

test('run reads bounded UTF-8 source locally, prints Markdown and treats disconnect as a lost write', async t => {
  const { cli, home, start, socket } = sandbox(t);
  const path = join(home, 'private 操作.js');
  const args = ['run', '--tab', '7', path, '--timeout', '3s'];
  for (const [content, error] of [[null, 'SCRIPT_FILE_ERROR'], ['  ', 'SCRIPT_FILE_ERROR'],
    [Buffer.from([255]), 'SCRIPT_FILE_ERROR'], ['a'.repeat(900 * 1024 + 1), 'TOO_LARGE'],
    ['x' + '\n'.repeat(500 * 1024), 'TOO_LARGE']]) {
    if (content !== null) writeFileSync(path, content);
    const result = await cli(...args, '--json');
    assert.equal(JSON.parse(result.out).error.code, error);
    assert.doesNotMatch(result.err + result.out, /private/);
  }
  const code = 'const x = "测试 🦊";\nreturn { x };';
  writeFileSync(path, code);
  const host = start();
  await waitFor(() => existsSync(socket));
  const pending = cli(...args);
  await waitFor(() => host.frames.length === 1);
  const req = host.frames[0];
  assert.ok(req.deadlineMs > Date.now() && req.deadlineMs <= Date.now() + 3000);
  assert.deepEqual(req, { v: 1, id: req.id, action: 'run', tab: 7, params: { code }, timeoutMs: 3000, deadlineMs: req.deadlineMs });
  const data = { tab: 7, result: { x: '测试 🦊' } };
  host.stdin.write(nativeFrame({ v: 1, id: req.id, ok: true, data }));
  assert.deepEqual(await pending, { code: 0, out: '- x: 测试 🦊\n', err: '' });
  const lost = cli(...args, '--json');
  await waitFor(() => host.frames.length === 2);
  host.stdin.end();
  assert.equal(JSON.parse((await lost).out).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(await host.exited, 0);
  assert.equal(host.frames.length, 2);
});

test('run preserves Markdown strings and renders nested lists unless --json is explicit', async t => {
  const { cli, home, start, socket } = sandbox(t);
  const path = join(home, 'task.js');
  writeFileSync(path, 'return document.title;');
  const host = start();
  await waitFor(() => existsSync(socket));
  const nested = { title: '示例', items: ['第一行\n第二行', false, 0, null] };
  for (const [result, expected] of [
    ['# 标题\n\n正文', '# 标题\n\n正文\n'],
    [nested, '- title: 示例\n- items:\n  - 第一行\n    第二行\n  - false\n  - 0\n  - null\n'],
    [nested, null],
  ]) {
    const pending = cli('run', '--tab', '7', path, ...(expected === null ? ['--json'] : []));
    await waitFor(() => host.frames.length === 1);
    const { id } = host.frames.shift();
    const response = { v: 1, id, ok: true, data: { tab: 7, result } };
    host.stdin.write(nativeFrame(response));
    const { out, err, code } = await pending;
    assert.equal(code, 0);
    assert.equal(err, '');
    if (expected === null) assert.deepEqual(JSON.parse(out), response);
    else assert.equal(out, expected);
  }
  host.stdin.end();
  assert.equal(await host.exited, 0);
});

test('select passes only the snapshot reference and option token; a lost reply is ambiguous', async t => {
  const { cli, start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const args = ['select', '--tab', '7', '@s7:e2'];
  assert.equal((await cli(...args, '2')).code, 2);
  const pending = cli(...args, 'o2');
  await waitFor(() => host.frames.length === 1);
  const req = host.frames.shift();
  assert.equal(req.action, 'select');
  assert.deepEqual(req.params, { ref: '@s7:e2', option: 'o2' });
  host.stdin.write(nativeFrame({ v: 1, id: req.id, ok: true, data: { tab: 7, matched: true } }));
  assert.match((await pending).out, /已选中并回读匹配/);
  const lost = cli(...args, 'o3', '--json');
  await waitFor(() => host.frames.length === 1);
  host.stdin.end();
  assert.equal(JSON.parse((await lost).out).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(await host.exited, 0);
  assert.equal(host.frames.length, 1);
});

test('check and uncheck confirm the requested state and never replay a lost request', async t => {
  const { cli, start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const args = ['--tab', '7', '@s7:e2'];
  for (const action of ['check', 'uncheck']) {
    assert.equal((await cli(action, ...args, 'true')).code, 2);
    const pending = cli(action, ...args);
    await waitFor(() => host.frames.length === 1);
    const req = host.frames.shift();
    assert.equal(req.action, action);
    assert.deepEqual(req.params, { ref: '@s7:e2' });
    const checked = action === 'check';
    host.stdin.write(nativeFrame({ v: 1, id: req.id, ok: true, data: { tab: 7, checked } }));
    assert.equal((await pending).out.trim(), `已核实：${checked ? '选中' : '未选中'}。`);
  }
  const pending = ['check', 'uncheck'].map(action => cli(action, ...args, '--json'));
  await waitFor(() => host.frames.length === 2);
  host.stdin.end();
  for (const result of await Promise.all(pending)) {
    assert.equal(JSON.parse(result.out).error.code, 'OUTCOME_UNKNOWN');
  }
  assert.equal(await host.exited, 0);
  assert.equal(host.frames.length, 2);
});

test('lost Native Port after click returns OUTCOME_UNKNOWN without a second request', async t => {
  const { cli, start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const pending = cli('click', '--tab', '7', '@s7:e2', '--json');
  await waitFor(() => host.frames.length === 1);
  host.stdin.end();
  const result = await pending;
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.out).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(await host.exited, 0);
  assert.equal(host.frames.length, 1);
  assert.equal(host.frames[0].tab, 7);
  assert.deepEqual(host.frames[0].params, { ref: '@s7:e2' });
});

test('CLI and Host round-trip diff, scroll and tab commands; lost writes are ambiguous', async t => {
  const { cli, start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const snapshot = { snapshotId: 's7', markdown: '', truncated: false };
  for (const [action, args, data, output, params = {}] of [
    ['find', ['--name', '搜索', '--exact'], snapshot, /没有匹配/, { name: '搜索', exact: true }],
    ['find', ['--role', 'button'], { ...snapshot, truncated: true }, /^\s*\[已截断\]/, { role: 'button' }],
    ['find', ['--text', '商品', '--context', '2'], { markdown: '', truncated: false }, /没有匹配/, { text: '商品', context: 2 }],
    ['snapshot', ['--scope', 'main', '-i'], snapshot, /^\s*$/, { scope: 'main', interactive: true }],
    ['wait', ['--text', '加载中', '--gone'], { condition: 'gone', elapsedMs: 30 }, /gone 已满足/, { text: '加载中', gone: true }],
    ['wait', ['--url-path', '/results'], { condition: 'urlPath', elapsedMs: 30 }, /urlPath 已满足/, { urlPath: '/results' }],
    ['wait', ['--stable', '1s'], { condition: 'stable', elapsedMs: 1100 }, /stable 已满足/, { stableMs: 1000 }],
    ['diff', [], { ...snapshot, reset: true, markdown: '# 内容' }, /完整快照 s7.*# 内容/s],
    ['diff', [], { ...snapshot, reset: false }, /差异 s7.*没有语义变化/s],
    ['scroll', ['down'], { before: 0, after: 99, atBoundary: true }, /0 → 99 px.*边界/, { direction: 'down' }],
    ['scroll', ['--ref', '@s7:e1'], { left: 5, top: -2 }, /左 5 px，上 -2 px/, { ref: '@s7:e1' }],
    ['press', ['@s7:e1', 'Enter'], { dispatched: true }, /合成按键 Enter.*核实/, { ref: '@s7:e1', key: 'Enter' }],
    ['hover', ['@s7:e1'], { dispatched: true }, /合成悬浮事件.*核实/, { ref: '@s7:e1' }],
    ['back', [], { requested: 'back' }, /已请求返回/],
    ['reload', [], { requested: 'reload' }, /已请求刷新/],
    ['close', [], { closed: true }, /标签页 7 已关闭/],
  ]) {
    const pending = cli(action, '--tab', '7', ...args);
    await waitFor(() => host.frames.length === 1);
    const req = host.frames.shift();
    assert.equal(req.action, action);
    assert.equal(req.tab, 7);
    assert.deepEqual(req.params, params);
    host.stdin.write(nativeFrame({ v: 1, id: req.id, ok: true, data: { tab: 7, ...data } }));
    const result = await pending;
    assert.equal(result.code, 0);
    assert.match(result.out, output);
  }
  const pending = [['scroll', 'up'], ['scroll', '--ref', '@s7:e1'], ['press', '@s7:e1', 'Escape'],
    ['hover', '@s7:e1'], ['back'], ['reload'], ['close']].map(([action, ...args]) =>
    cli(action, '--tab', '7', '--json', ...args));
  await waitFor(() => host.frames.length === pending.length);
  host.stdin.end();
  for (const result of await Promise.all(pending)) {
    assert.equal(JSON.parse(result.out).error.code, 'OUTCOME_UNKNOWN');
  }
});

test('CLI and Host preserve legacy read and expose only validated continuation tokens', async t => {
  const { cli, start, socket } = sandbox(t);
  const host = start();
  await waitFor(() => existsSync(socket));
  const cursor = 'c' + 'a'.repeat(32);
  for (const [args, params, fields, output] of [
    [[], {}, {}, /已截断.*--limit/],
    [['--frames'], { frames: true }, {}, /已截断.*--tab 7 --frames --limit/],
    [['--frames', '--limit', '20'], { frames: true, limit: 20 }, { nextCursor: cursor }, /--tab 7 --cursor/],
    [['--limit', '20'], { limit: 20 }, { nextCursor: cursor }, new RegExp(`续读：ycu read --tab 7 --cursor ${cursor}`)],
    [['--cursor', cursor], { cursor }, { nextCursor: null }, /总上限/],
    [['--cursor', cursor], { cursor }, { nextCursor: null, truncated: false }, /^正文\n\[已读完\]\n$/],
  ]) {
    const pending = cli('read', '--tab', '7', ...args);
    await waitFor(() => host.frames.length === 1);
    const request = host.frames.shift();
    assert.deepEqual(request.params, params);
    const data = { tab: 7, markdown: '正文', truncated: true, ...fields };
    host.stdin.write(nativeFrame({ v: 1, id: request.id, ok: true, data }));
    const result = await pending;
    assert.equal(result.code, 0);
    assert.match(result.out, output);
  }
  host.stdin.end();
  assert.equal(await host.exited, 0);
});
