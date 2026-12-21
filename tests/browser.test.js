import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { handle } from '../extension/browser.js';
import { MAX_BYTES } from '../extension/protocol.js';

const req = { v: 1, id: 'id', action: 'tabs', params: {}, timeoutMs: 500 };
const origins = ['http://*/*', 'https://*/*'];
const api = (tabs, granted = true) => ({
  runtime: { getManifest: () => ({ version: '0.1.0', host_permissions: origins }) },
  permissions: { contains: async query => granted && query.origins === origins },
  tabs: { query: async () => tabs },
});

test('tabs exclude incognito, internal pages, store pages and unavailable targets; strip URL secrets', async () => {
  const tabs = [
    { id: 1, active: false, title: '页面', url: 'https://name:pass@test.example:8443/docs?q=secret#frag' },
    { id: 2, active: true, url: 'http://localhost/' },
    { id: 3, url: 'http://localhost/', incognito: true },
    { id: 4, url: 'chrome://settings/' }, { id: 5, url: 'file:///tmp/foo' },
    { id: 6, url: 'https://chromewebstore.google.com/' }, { id: 7, url: 'https://chrome.google.com/webstore/app' },
    { id: -1, url: 'https://example.org/' }, { id: 8, pendingUrl: 'https://example.org/' },
  ];
  assert.deepEqual((await handle(req, api(tabs))).data.tabs, [
    { tab: 1, active: false, title: '页面', url: 'https://test.example:8443/docs' },
    { tab: 2, active: true, title: '', url: 'http://localhost/' },
  ]);
});

test('site access is reported independently of connectivity and empty tab lists', async () => {
  const restricted = api([], false);
  restricted.tabs.query = assert.fail;
  assert.deepEqual((await handle({ ...req, action: 'status' }, restricted)).data,
    { extensionVersion: '0.1.0', siteAccess: false });
  assert.equal((await handle(req, restricted)).error.code, 'PERMISSION_DENIED');
  assert.deepEqual((await handle(req, api([]))).data.tabs, []);
});

test('doctor checks loaded capabilities independently, without opening or inspecting pages', async () => {
  const probe = { ...req, action: 'doctor' };
  const browser = api([], false);
  const extensionId = 'b'.repeat(32);
  browser.runtime.id = extensionId;
  browser.tabs = { query: assert.fail, captureVisibleTab: assert.fail };
  assert.deepEqual((await handle(probe, browser)).data, {
    extensionId, extensionVersion: '0.1.0', siteAccess: false,
    userScripts: false, visibleScreenshot: false, backgroundScreenshot: false,
  });
  browser.runtime.getManifest = () => ({ version: '1', host_permissions: ['<all_urls>'] });
  browser.permissions.contains = async () => true;
  browser.userScripts = { execute: assert.fail, getScripts: async () => [] };
  browser.debugger = { attach: assert.fail, sendCommand: assert.fail, detach: assert.fail };
  assert.deepEqual((await handle(probe, browser)).data, {
    extensionId, extensionVersion: '1', siteAccess: true,
    userScripts: true, visibleScreenshot: true, backgroundScreenshot: true,
  });
  browser.permissions.contains = browser.userScripts.getScripts = async () => { throw Error('private'); };
  const { data } = await handle(probe, browser);
  assert.equal(data.siteAccess, null);
  assert.equal(data.userScripts, null);
  assert.equal(data.visibleScreenshot, true);
});

test('unsupported requests and oversized responses never reach the native port as successes', async () => {
  assert.equal((await handle({ ...req, action: 'eval' }, {})).error.code, 'INVALID_REQUEST');
  const tab = { id: 1, active: true, title: '页'.repeat(MAX_BYTES / 3), url: 'https://example.org/' };
  assert.equal((await handle(req, api([tab]))).error.code, 'TOO_LARGE');
});

test('worker wake, browser startup and install events share a single connection', async t => {
  const listeners = {};
  const event = name => ({ addListener(fn) { listeners[name] = fn; } });
  const ports = [];
  globalThis.chrome = {
    runtime: {
      onInstalled: event('install'), onStartup: event('startup'),
      connectNative(name) {
        assert.equal(name, 'com.yonder.chrome');
        const port = { onMessage: event('message'), onDisconnect: event('disconnect') };
        ports.push(port);
        return port;
      },
    },
  };
  t.after(() => { delete globalThis.chrome; });
  await import('../extension/background.js');
  listeners.startup();
  listeners.install();
  assert.equal(ports.length, 1);
  listeners.disconnect();
  listeners.startup();
  assert.equal(ports.length, 1);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(ports.length, 2);
});

test('open preserves the destination, requests activation only explicitly and respects site access', async () => {
  const open = { ...req, action: 'open', params: { url: 'https://example.org/?q=test#first' } };
  const browser = api([]);
  let options;
  browser.tabs.create = async o => { options = o; return { id: 9 }; };
  assert.deepEqual((await handle(open, browser)).data, { tab: 9 });
  assert.deepEqual(options, { url: open.params.url, active: false });
  open.params.active = true;
  assert.deepEqual((await handle(open, browser)).data, { tab: 9 });
  assert.deepEqual(options, open.params);
  assert.equal((await handle(open, api([], false))).error.code, 'PERMISSION_DENIED');
});

function pages(dispatch) {
  const browser = api([]);
  const url = 'https://example.org/';
  browser.tabs.get = async id => ({ id, url, active: false });
  browser.scripting = {
    async executeScript({ target, world, args }) {
      const documentId = 'doc-' + target.tabId;
      assert.equal(world, 'ISOLATED');
      if (!args) return [{ documentId, result: { installed: true, url } }];
      assert.deepEqual(target.documentIds, [documentId]);
      return [{ documentId, result: await dispatch(target.tabId, ...args) }];
    },
  };
  return browser;
}

const read = { ...req, action: 'read', tab: 1 };
const click = { ...read, action: 'click', params: { ref: '@s7:e1' } };

const wait = { ...read, action: 'wait', params: { ready: true }, timeoutMs: 2000 };

test('wait backs off per request, clipping sleeps to the remaining deadline', async t => {
  let now = 0;
  const probes = [], sleeps = [];
  t.mock.method(Date, 'now', () => now);
  const timer = setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    if (ms > 500) return timer(fn, ms); // Worker deadline timer.
    sleeps.push(ms);
    now += ms;
    queueMicrotask(fn);
  });
  const browser = pages(() => {
    probes.push(now);
    return { data: { satisfied: now >= 5250 } };
  });
  const result = await handle({ ...wait, timeoutMs: 5150 }, browser);
  assert.equal(result.error.code, 'TIMEOUT');
  assert.deepEqual(sleeps, [100, 150, 250, ...Array(9).fill(500), 150]);
  assert.equal(now, 5150);
  assert.equal(probes.length, 13); // Fixed 150 ms polling would take 35 probes.
  assert.equal((await handle(wait, browser)).data.elapsedMs, 100);
  assert.deepEqual(probes.slice(-2), [5150, 5250]);
});

test('wait propagates traversal failures without treating partial text as a sample', async () => {
  for (const params of [{ stableMs: 100 }, { text: 'loading', gone: true }, { role: 'button' }]) {
    let calls = 0;
    const browser = pages(() => { calls++; return { error: 'DOM_LIMIT' }; });
    assert.equal((await handle({ ...wait, params }, browser)).error.code, 'DOM_LIMIT');
    assert.equal(calls, 1);
  }
});

test('path waits only match the exact committed pathname and never inject', async () => {
  const browser = api([]);
  const url = 'https://example.org/results';
  const states = [
    { pendingUrl: url, status: 'loading' },
    { url, pendingUrl: url + '/other' },
    { url: 'https://example.org/?q=/results#/results' },
    { url: url + '/' },
    { url: url + '?q=secret#frag', status: 'loading' },
  ];
  browser.tabs.get = async id => ({ id, ...states.shift() });
  const result = await handle({ ...wait, params: { urlPath: '/results' } }, browser);
  assert.equal(result.data.condition, 'urlPath');
  assert.equal(states.length, 0);
  assert.deepEqual(Object.keys(result.data).sort(), ['condition', 'elapsedMs', 'tab']);
});

test('stable waits restart on changed text, same-URL replacement, interrupted probes and pending navigation', async t => {
  const browser = pages(assert.fail);
  const url = 'https://example.org/';
  let round = 0, lastSample;
  const confirmations = [];
  // Each tab observation advances beyond the 50 ms window, independent of timer jitter.
  t.mock.method(Date, 'now', () => round * 100);
  browser.tabs.get = async id => {
    round++;
    return { id, url, pendingUrl: round === 6 ? url : undefined };
  };
  browser.scripting.executeScript = async ({ args }) => {
    const documentId = round < 3 ? 'a' : 'b';
    if (round === 4) throw Error('interrupted');
    if (lastSample === round) {
      confirmations.push(round);
      return [{ documentId: round === 8 ? 'c' : documentId, result: url }];
    }
    if (!args) return [{ documentId, result: { installed: true, url } }];
    lastSample = round;
    return [{ documentId, result: { data: { revision: round === 1 ? 1 : 2 } } }];
  };
  const result = await handle({ ...wait, params: { stableMs: 50 } }, browser);
  assert.equal(result.data.condition, 'stable');
  assert.deepEqual(confirmations, [8, 10]);
  assert.equal(round, 11);
});

test('changing content cannot extend the original wait deadline', async () => {
  let revision = 0;
  const browser = pages(() => ({ data: { revision: ++revision } }));
  const result = await handle({ ...wait, params: { stableMs: 50 }, deadlineMs: Date.now() + 300 }, browser);
  assert.equal(result.error.code, 'TIMEOUT');
  assert.ok(revision > 1);
});

test('gone does not succeed on loading, failed probes, replaced documents or a new pending URL', async () => {
  const browser = pages(assert.fail);
  const url = 'https://example.org/';
  let round = 0, checks = 0;
  browser.tabs.get = async id => {
    round++;
    return { id, url, status: round === 1 ? 'loading' : 'complete', pendingUrl: round === 5 ? url : undefined };
  };
  let confirming = false;
  browser.scripting.executeScript = async ({ args }) => {
    if (round === 2) throw new Error('frame removed');
    if (args) {
      checks++;
      confirming = true;
      return [{ documentId: 'a', result: { data: { satisfied: true } } }];
    }
    if (confirming) {
      confirming = false;
      return [{ documentId: round === 3 ? 'b' : 'a', result: url }];
    }
    return [{ documentId: 'a', result: { installed: true, url } }];
  };
  const result = await handle({ ...wait, params: { text: '加载中', gone: true } }, browser);
  assert.equal(result.data.condition, 'gone');
  assert.equal(checks, 3);
  assert.equal(round, 7);
});

test('wait follows redirects and same-URL document replacements through probe, install and dispatch', async () => {
  const browser = pages(assert.fail);
  let round = 0;
  const calls = [];
  let url;
  browser.tabs.get = async id => {
    round++;
    url = `https://example.org/${Math.min(round, 3)}`;
    return { id, url };
  };
  browser.scripting.executeScript = async ({ target, files, args }) => {
    const documentId = `doc-${round}`;
    calls.push([target.tabId, target.documentIds?.[0], files ? 'install' : args ? 'wait' : 'probe']);
    if (round === 1) throw new Error('frame removed');
    if (!target.documentIds) return [{ documentId, result: { url, installed: round > 3 } }];
    if (round < 5) throw new Error('document replaced');
    return [{ documentId, result: { data: { satisfied: true } } }];
  };
  assert.equal((await handle(wait, browser)).data.condition, 'ready');
  assert.deepEqual(calls, [
    [1, undefined, 'probe'], [1, undefined, 'probe'], [1, 'doc-2', 'install'],
    [1, undefined, 'probe'], [1, 'doc-3', 'install'], [1, undefined, 'probe'], [1, 'doc-4', 'wait'],
    [1, undefined, 'probe'], [1, 'doc-5', 'wait'],
  ]);
});

test('wait rechecks permission, tab and restrictions after injection fails; writes never retry', async () => {
  for (const code of ['PERMISSION_DENIED', 'TAB_GONE', 'RESTRICTED_PAGE']) {
    const browser = pages(assert.fail);
    let probes = 0;
    browser.scripting.executeScript = async () => {
      probes++;
      if (code === 'PERMISSION_DENIED') browser.permissions.contains = async () => false;
      if (code === 'TAB_GONE') browser.tabs.get = async () => null;
      if (code === 'RESTRICTED_PAGE') browser.tabs.get = async id => ({ id, pendingUrl: 'chrome://settings/' });
      throw new Error('injection failed');
    };
    assert.equal((await handle(wait, browser)).error.code, code);
    assert.equal(probes, 1);
  }
  const browser = pages(assert.fail);
  let probes = 0;
  browser.scripting.executeScript = async () => { probes++; throw new Error('denied'); };
  assert.equal((await handle(wait, browser)).error.code, 'RESTRICTED_PAGE');
  assert.equal(probes, 2);
  assert.equal((await handle(click, browser)).error.code, 'RESTRICTED_PAGE');
  assert.equal(probes, 3);
});

test('a continuation never installs a reader in another document or bypasses site access', async () => {
  const request = { ...read, params: { cursor: 'c' + '1'.repeat(32) } };
  const browser = pages(assert.fail);
  let probes = 0;
  browser.scripting.executeScript = async () => {
    probes++;
    return [{ documentId: 'new', result: { installed: false, url: 'https://example.org/' } }];
  };
  assert.equal((await handle(request, browser)).error.code, 'STALE_CURSOR');
  browser.tabs.get = async id => ({ id, pendingUrl: 'https://example.org/' });
  assert.equal((await handle(request, browser)).error.code, 'STALE_CURSOR');
  browser.permissions.contains = async () => false;
  assert.equal((await handle(request, browser)).error.code, 'PERMISSION_DENIED');
  assert.equal(probes, 1);
});

test('target checks do not fall back to another tab or reuse revoked access', async () => {
  let calls = 0;
  const browser = pages(() => { calls++; return { data: { dispatched: true } }; });
  assert.ok((await handle(click, browser)).ok);
  browser.tabs.get = async () => ({ id: 2, active: true, url: 'https://example.org/' });
  assert.equal((await handle(click, browser)).error.code, 'TAB_GONE');
  browser.tabs.get = async () => ({ id: 1, url: 'chrome://settings' });
  assert.equal((await handle(click, browser)).error.code, 'RESTRICTED_PAGE');
  browser.permissions.contains = async () => false;
  assert.equal((await handle(click, browser)).error.code, 'PERMISSION_DENIED');
  assert.equal(calls, 1);
});

test('an expired queued call cannot dispatch or unblock its successors; other tabs progress', async () => {
  const calls = [];
  const gate = Promise.withResolvers();
  const browser = pages(async (tab, action) => {
    calls.push([tab, action]);
    if (tab === 1) await gate.promise;
    return { data: { markdown: '', truncated: false } };
  });
  const first = handle(read, browser);
  const expired = handle({ ...click, timeoutMs: 25 }, browser);
  const last = handle(read, browser);
  assert.ok((await handle({ ...read, tab: 2 }, browser)).ok);
  assert.equal((await expired).error.code, 'TIMEOUT');
  assert.deepEqual(calls, [[1, 'read'], [2, 'read']]);
  gate.resolve();
  assert.ok((await first).ok);
  assert.ok((await last).ok);
  assert.deepEqual(calls, [[1, 'read'], [2, 'read'], [1, 'read']]);
});

test('queue, probe and page share the incoming deadline instead of resetting the budget', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const deadlines = [];
  const browser = pages((tab, action, params, url, deadline) => {
    deadlines.push(deadline);
    return { data: { markdown: '', truncated: false } };
  });
  assert.ok((await handle({ ...read, deadlineMs: 1200 }, browser)).ok);
  assert.ok((await handle({ ...read, deadlineMs: 9000 }, browser)).ok);
  assert.deepEqual(deadlines, [1200, 1500]);
  assert.equal((await handle({ ...click, deadlineMs: now }, browser)).error.code, 'TIMEOUT');

  let probes = 0;
  browser.scripting.executeScript = async () => {
    probes++;
    now += 100;
    return [{ documentId: 'old', result: { url: 'https://example.org/', installed: false } }];
  };
  const first = handle({ ...read, deadlineMs: 1100 }, browser);
  const queued = handle({ ...click, deadlineMs: 1100 }, browser);
  assert.equal((await first).error.code, 'TIMEOUT');
  assert.equal((await queued).error.code, 'TIMEOUT');
  assert.equal(probes, 1); // no installation or further probe at the deadline
});

test('lost renderer reply after click is ambiguous and is never replayed', async () => {
  let count = 0;
  const browser = pages(() => { count++; throw new Error('private page content'); });
  const result = await handle(click, browser);
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(count, 1);
});

const shot = { ...read, action: 'screenshot', params: { format: 'png' } };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function camera() {
  const browser = pages(assert.fail);
  const calls = [];
  const tab = { id: 1, url: 'https://example.org/', active: false };
  browser.tabs.get = async () => tab;
  let documentId = 'doc';
  browser.scripting.executeScript = async ({ target, func, world }) => {
    assert.deepEqual(target, { tabId: 1 });
    assert.equal(world, 'ISOLATED');
    return [{ documentId, result: runInNewContext(`(${func})()`, { location: { href: tab.url } }) }];
  };
  browser.debugger = {
    async attach(...args) { calls.push(['attach', ...args]); },
    async sendCommand(...args) { calls.push(['capture', ...args]); return { data: png }; },
    async detach(...args) { calls.push(['detach', ...args]); },
  };
  return { browser, tab, calls, navigate() { documentId = 'new'; } };
}

test('active screenshot uses only the target window, drops switch races and never falls back to debugger', async () => {
  for (const phase of ['success', 'switch', 'moved', 'denied', 'failed', 'inactive']) {
    const { browser, calls, tab } = camera();
    tab.active = true;
    tab.windowId = 42;
    const listeners = new Map();
    for (const event of ['onActivated', 'onDetached']) {
      browser.tabs[event] = {
        addListener(fn) { listeners.set(event, fn); },
        removeListener(fn) { if (listeners.get(event) === fn) listeners.delete(event); },
      };
    }
    if (phase !== 'denied') {
      const allowed = [...origins, '<all_urls>'];
      browser.runtime.getManifest = () => ({ host_permissions: allowed });
      browser.permissions.contains = async query => query.origins === allowed;
    }
    let captured;
    browser.tabs.captureVisibleTab = async (...args) => {
      captured = args;
      listeners.get('onActivated')({ windowId: 43, tabId: 7 });
      if (phase === 'switch') {
        listeners.get('onActivated')({ windowId: 42, tabId: 7 });
        listeners.get('onActivated')({ windowId: 42, tabId: 1 });
      }
      if (phase === 'moved') listeners.get('onDetached')(1);
      if (phase === 'inactive') tab.active = false;
      if (phase === 'failed') throw Error('private');
      return 'data:image/png;base64,' + png;
    };
    const result = await handle(shot, browser);
    assert.deepEqual(calls, []);
    assert.equal(listeners.size, 0);
    assert.deepEqual(captured, phase === 'denied' ? undefined : [42, { format: 'png' }]);
    if (phase === 'success') assert.deepEqual(result.data, { tab: 1, image: png });
    else assert.equal(result.error.code, phase === 'denied' ? 'SCREENSHOT_DISABLED' : 'SCREENSHOT_FAILED');
  }
});

test('screenshot targets only the specified tab and checks site access before attaching', async () => {
  const { browser, calls } = camera();
  const target = { tabId: 1 };
  assert.deepEqual((await handle(shot, browser)).data, { tab: 1, image: png });
  assert.deepEqual(calls, [
    ['attach', target, '1.3'],
    ['capture', target, 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }],
    ['detach', target],
  ]);
  browser.permissions.contains = async () => false;
  assert.equal((await handle(shot, browser)).error.code, 'PERMISSION_DENIED');
  assert.equal(calls.length, 3);
  assert.equal((await handle(shot, pages(assert.fail))).error.code, 'BACKGROUND_CAPTURE_DISABLED');
});

test('screenshot drops changed, invalid and oversized frames and never detaches a failed attach', async () => {
  for (const phase of ['attach', 'navigate', 'reload', 'capture', 'invalid', 'oversize']) {
    const { browser, tab, calls, navigate } = camera();
    if (phase === 'attach') browser.debugger.attach = async () => { throw Error('private'); };
    if (phase === 'navigate') browser.debugger.attach = async () => { tab.pendingUrl = 'https://example.org/new'; };
    browser.debugger.sendCommand = async () => {
      calls.push(['capture']);
      if (phase === 'reload') navigate();
      if (phase === 'capture') throw Error('private');
      if (phase === 'invalid') return { data: 'private' };
      if (phase === 'oversize') return { data: 'x'.repeat(MAX_BYTES + 1) };
      return { data: png };
    };
    const result = await handle(shot, browser);
    assert.equal(result.error.code, phase === 'oversize' ? 'TOO_LARGE' : 'SCREENSHOT_FAILED');
    assert.doesNotMatch(JSON.stringify(result), /private|iVBOR/);
    assert.deepEqual(calls.map(([op]) => op), phase === 'attach' ? []
      : phase === 'navigate' ? ['detach'] : ['attach', 'capture', 'detach']);
  }
});

test('screenshot detaches on stalled capture or late attach without overlapping a newer session', async () => {
  for (const lateAttach of [false, true]) {
    const { browser, calls } = camera();
    const gate = Promise.withResolvers();
    const detached = Promise.withResolvers();
    browser.debugger[lateAttach ? 'attach' : 'sendCommand'] = () => gate.promise;
    browser.debugger.detach = () => detached.resolve();
    assert.equal((await handle({ ...shot, timeoutMs: 40 }, browser)).error.code, 'TIMEOUT');
    if (lateAttach) {
      assert.equal((await handle(shot, browser)).error.code, 'BUSY');
      gate.resolve();
    }
    await detached.promise;
    assert.equal(calls.length, lateAttach ? 0 : 1);
  }
});

const run = { ...read, action: 'run', params: { code: 'return 1;' } };

test('run pins an async script to the main document and keeps results inside data.result', async () => {
  const browser = pages(assert.fail);
  const context = { location: { href: 'https://example.org/' }, document: { title: '中文' } };
  browser.userScripts = {
    async getScripts() { return []; },
    async execute({ target, world, js }) {
      assert.deepEqual(target, { tabId: 1, documentIds: ['doc-1'] });
      assert.equal(world, 'MAIN');
      assert.equal(js.length, 1);
      return [{ documentId: 'doc-1', result: await runInNewContext(js[0].code, context) }];
    },
  };
  const script = code => handle({ ...run, params: { code } }, browser);
  const result = await script('return { tab: 9, error: "x", title: await Promise.resolve(document.title) }; // end');
  assert.deepEqual(result.data, { tab: 1, result: { tab: 9, error: 'x', title: '中文' } });
  assert.deepEqual((await script('void 0;')).data, { tab: 1, result: null });
  const error = await script('throw Error("private");');
  assert.equal(error.error.code, 'SCRIPT_ERROR');
  assert.doesNotMatch(JSON.stringify(error), /private/);
  assert.equal((await script('const x = {}; x.x = x; return x;')).error.code, 'INVALID_RESULT');
  assert.equal((await script(`return '页'.repeat(${MAX_BYTES / 3});`)).error.code, 'TOO_LARGE');
  context.Date = { now: () => Infinity };
  assert.equal((await script('document.title = "late";')).error.code, 'TIMEOUT');
  delete context.Date;
  context.location.href += 'changed';
  assert.equal((await script('document.title = "wrong";')).error.code, 'BROWSER_ERROR');
  assert.equal(context.document.title, '中文');
});

test('run respects the user script toggle, filters forged replies and never retries lost writes', async () => {
  const browser = pages(assert.fail);
  assert.equal((await handle(run, browser)).error.code, 'USER_SCRIPTS_DISABLED');
  let calls = 0;
  browser.userScripts = {
    async getScripts() { throw Error(); },
    async execute() { calls++; throw Error('lost'); },
  };
  assert.equal((await handle(run, browser)).error.code, 'USER_SCRIPTS_DISABLED');
  assert.equal(calls, 0);
  browser.userScripts.getScripts = async () => [];
  assert.equal((await handle(run, browser)).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(calls, 1);
  browser.userScripts.execute = async () => [{ documentId: 'doc-1', result: { error: 'private', data: { tab: 2 } } }];
  assert.equal((await handle(run, browser)).error.code, 'OUTCOME_UNKNOWN');
  browser.userScripts.execute = async () => new Promise(() => {});
  assert.equal((await handle({ ...run, timeoutMs: 25 }, browser)).error.code, 'OUTCOME_UNKNOWN');
});

test('activate selects only the checked tab, needs no page script and leaves an active tab alone', async () => {
  const activate = { ...read, action: 'activate' };
  const browser = api([]);
  const current = { id: 1, url: 'https://example.org/', active: false };
  browser.tabs.get = async () => current;
  const calls = [];
  browser.tabs.update = async (id, options) => {
    calls.push([id, options]);
    return Object.assign(current, options);
  };
  const selected = { tab: 1, active: true };
  assert.deepEqual((await handle(activate, browser)).data, selected);
  assert.deepEqual((await handle(activate, browser)).data, selected);
  assert.deepEqual(calls, [[1, { active: true }]]);
  assert.equal((await handle({ ...read, action: 'close' }, browser)).error.code, 'ACTIVE_TAB');
  current.active = false;
  for (const result of [undefined, current, { id: 2, active: true }]) {
    browser.tabs.update = async () => result;
    assert.equal((await handle(activate, browser)).error.code, 'OUTCOME_UNKNOWN');
  }
});

test('activate rejects missing, restricted and navigating targets before switching tabs', async () => {
  const activate = { ...read, action: 'activate' };
  assert.equal((await handle(activate, api([], false))).error.code, 'PERMISSION_DENIED');
  const browser = api([]);
  let updates = 0;
  browser.tabs.update = async () => { updates++; };
  const tab = { id: 1, active: false, url: 'https://example.org/' };
  for (const [target, code] of [
    [null, 'TAB_GONE'], [{ ...tab, id: 2 }, 'TAB_GONE'], [{ ...tab, incognito: true }, 'RESTRICTED_PAGE'],
    [{ ...tab, url: 'chrome://settings/' }, 'RESTRICTED_PAGE'], [{ ...tab, pendingUrl: tab.url }, 'BROWSER_ERROR'],
  ]) {
    browser.tabs.get = async () => target;
    assert.equal((await handle(activate, browser)).error.code, code);
  }
  assert.equal(updates, 0);
});

test('reload and verified close target only the checked ID, without page injection', async () => {
  const browser = api([]);
  const calls = [];
  const current = { id: 1, url: 'https://example.org/', active: false };
  browser.tabs.get = async () => current;
  for (const method of ['reload', 'remove']) {
    browser.tabs[method] = async tab => calls.push([method, tab]);
  }
  assert.deepEqual((await handle({ ...read, action: 'reload' }, browser)).data, { tab: 1, requested: 'reload' });
  const close = { ...read, action: 'close' };
  current.active = true;
  assert.equal((await handle(close, browser)).error.code, 'ACTIVE_TAB');
  current.active = false;
  current.pendingUrl = 'https://example.org/next';
  assert.equal((await handle(close, browser)).error.code, 'BROWSER_ERROR');
  delete current.pendingUrl;
  assert.deepEqual((await handle(close, browser)).data, { tab: 1, closed: true });
  assert.deepEqual(calls, [['reload', 1], ['remove', 1]]);
});

test('close requires positive verification, not a hidden URL or a failed query', async () => {
  const browser = api([{ id: 1 }]);
  browser.tabs.get = async id => ({ id, url: 'https://example.org/', active: false });
  let removed = 0;
  browser.tabs.remove = async () => { removed++; };
  const close = { ...read, action: 'close' };
  assert.equal((await handle(close, browser)).error.code, 'OUTCOME_UNKNOWN');
  browser.tabs.query = async () => { throw new Error(); };
  assert.equal((await handle(close, browser)).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(removed, 2);
});

test('a delayed target check cannot close a tab after timeout', async () => {
  const gate = Promise.withResolvers();
  const browser = api([]);
  browser.tabs.get = () => gate.promise;
  let removed = false;
  browser.tabs.remove = async () => { removed = true; };
  const result = await handle({ ...read, action: 'close', timeoutMs: 25 }, browser);
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN');
  gate.resolve({ id: 1, url: 'https://example.org/', active: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(removed, false);
});
