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

test('open preserves the destination, never requests activation and respects site access', async () => {
  const open = { ...req, action: 'open', params: { url: 'https://example.org/?q=test#first' } };
  const browser = api([]);
  let options;
  browser.tabs.create = async o => { options = o; return { id: 9 }; };
  assert.deepEqual((await handle(open, browser)).data, { tab: 9 });
  assert.deepEqual(options, { url: open.params.url, active: false });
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

test('lost renderer reply after click is ambiguous and is never replayed', async () => {
  let count = 0;
  const browser = pages(() => { count++; throw new Error('private page content'); });
  const result = await handle(click, browser);
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(count, 1);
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
