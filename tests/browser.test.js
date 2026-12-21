import test from 'node:test';
import assert from 'node:assert/strict';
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
