import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the isolated-world scripts with a mutable document and clock.
function documentWith(data) {
  const events = {};
  let now = 0;
  const body = { nodeType: 3, data };
  const location = new URL('https://example.org/');
  const context = {
    location, crypto, Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 }, Date: { now: () => now },
    document: { body, querySelectorAll: () => [] },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    addEventListener(name, handler) { events[name] = handler; },
    navigation: { addEventListener(name, handler) { events[name] = handler; } },
    setTimeout() {}, clearTimeout() {},
  };
  for (const file of ['semantic', 'index']) {
    const path = new URL(`../extension/content/${file}.js`, import.meta.url);
    runInNewContext(readFileSync(path, 'utf8'), context);
  }
  const read = (params = {}) => context.ycu('read', params, location.href, now + 1000);
  const probe = params => context.ycu('wait', params, location.href, now + 1000).data;
  const wait = params => probe(params).satisfied;
  const find = params => context.ycu('find', params, location.href, now + 1000).data;
  return { document: context.document, body, location, events, read, find, probe, wait, expire() { now += 300_000; } };
}

test('continuations use frozen text, retry the last response and reject superseded positions', () => {
  const { body, read } = documentWith('12345');
  const first = read({ limit: 2 }).data;
  assert.equal(first.markdown, '12');
  body.data = '变更后的正文';
  assert.equal(read().data.markdown, body.data);
  const cursor = first.nextCursor;
  const second = read({ cursor }).data;
  assert.equal(second.markdown, '34');
  assert.deepEqual(read({ cursor }).data, second);
  const last = read({ cursor: second.nextCursor }).data;
  assert.equal(last.markdown, '5');
  assert.equal(last.truncated, false);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(read({ cursor: second.nextCursor }).data, last);
  assert.equal(read({ cursor }).error, 'STALE_CURSOR');
  assert.equal(read({ limit: 10 }).data.markdown, body.data);
  assert.equal(read({ cursor: second.nextCursor }).error, 'STALE_CURSOR');
});

test('reading is local to one document and expires on navigation or idle timeout', () => {
  const a = documentWith('12345');
  const b = documentWith('12345');
  const start = () => a.read({ limit: 2 }).data.nextCursor;
  const cursor = start();
  assert.equal(b.read({ cursor }).error, 'STALE_CURSOR');
  for (const invalidate of [start, ...Object.values(a.events), a.expire, () => { a.location.href += 'new'; }]) {
    const cursor = start();
    invalidate();
    assert.equal(a.read({ cursor }).error, 'STALE_CURSOR');
  }
});

test('a single oversized block yields a bounded, explicitly incomplete Unicode prefix', () => {
  const { read } = documentWith('字'.repeat(3_999_999) + '🚀尾');
  assert.equal(read().data.markdown, ''); // Legacy read only emits whole blocks.
  let page = read({ limit: 120000 }).data;
  let length = 0;
  for (;;) {
    assert.ok(page.markdown.length > 0 && page.markdown.length <= 120000);
    assert.ok(page.markdown.isWellFormed());
    assert.equal(page.truncated, true);
    length += page.markdown.length;
    assert.ok(length <= 4_000_000);
    if (page.nextCursor === null) break;
    page = read({ cursor: page.nextCursor }).data;
  }
  assert.equal(length, 3_999_999);
});

// Minimal document tree for the frame traversal and shared output budgets.
function framed(...children) {
  const element = (localName, childNodes = []) => ({
    localName, childNodes, nodeType: 1, getAttribute: () => null,
    matches: selector => selector.split(',').includes(localName),
  });
  return {
    ...element('iframe'), clientWidth: 300, clientHeight: 150,
    contentDocument: {
      location: new URL('https://example.org/article'), readyState: 'complete', querySelectorAll: () => [],
      documentElement: element('html'), body: element('body', children.map(child =>
        typeof child === 'string' ? { nodeType: 3, data: child } : child)),
    },
  };
}

test('find filters raw lines before truncating and merges overlapping windows without minting refs', () => {
  const { document, find } = documentWith('');
  const lines = ['a'.repeat(120001), '前', '商品@1', '中', '商品@2', '后', '其他', '另一个', '商品@3'];
  const body = framed().contentDocument.body;
  document.body = body;
  body.childNodes = lines.map(line => framed(line).contentDocument.body);
  const result = find({ text: '商品@', context: 1 });
  assert.equal(result.markdown, '前\n商品\\@1\n中\n商品\\@2\n后\n另一个\n商品\\@3');
  assert.equal(result.truncated, false);
  assert.equal(result.snapshotId, undefined);
  assert.equal(find({ text: '商品@1' }).markdown, '商品\\@1');
  assert.equal(find({ text: 'a' }).truncated, true);
  assert.equal(find({ text: '不存在' }).markdown, '');
});

test('stability compares normalized body text past the output limit without returning text', () => {
  const prefix = 'x'.repeat(130000);
  const { document, body, events, probe } = documentWith(prefix + '  初始');
  const sample = () => probe({ stableMs: 500 });
  document.readyState = 'interactive';
  assert.equal(sample().revision, undefined);
  document.readyState = 'complete';
  const first = sample();
  assert.deepEqual(Object.keys(first), ['revision']);
  body.data = prefix + '\n初始  ';
  assert.equal(sample().revision, first.revision);
  body.data = prefix + ' 变更';
  const changed = sample();
  assert.notEqual(changed.revision, first.revision);
  events.currententrychange();
  assert.notEqual(sample().revision, changed.revision);
});

test('gone requires a complete document, body and successful negative text match', () => {
  const { body, document, wait } = documentWith('加载中');
  const gone = () => wait({ text: '加载中', gone: true });
  document.readyState = 'complete';
  assert.equal(gone(), false);
  body.data = '';
  for (const state of ['loading', 'interactive', 'complete']) {
    document.readyState = state;
    assert.equal(gone(), state === 'complete');
  }
  document.body = null;
  assert.equal(gone(), false);
});

test('ready requires a non-loading document and visible text or a control, not an input value', () => {
  const { document, wait } = documentWith('');
  const body = framed().contentDocument.body;
  document.body = body;
  body.querySelectorAll = () => body.childNodes;
  const ready = () => wait({ ready: true });
  document.readyState = 'complete';
  assert.equal(ready(), false);
  const input = {
    nodeType: 1, localName: 'input', type: 'search', value: 'private', ownerDocument: document,
    isConnected: true, parentElement: body, getAttribute: () => null, getClientRects: () => [],
    matches: selector => selector.split(',').includes('input'),
  };
  body.childNodes.push(input);
  assert.equal(ready(), false);
  input.getClientRects = () => [{}];
  document.readyState = 'loading';
  assert.equal(ready(), false);
  document.readyState = 'interactive';
  assert.equal(ready(), true);
  assert.equal(wait({ text: 'private' }), false);
  body.childNodes.push({ nodeType: 3, data: '搜索  结果' });
  assert.equal(wait({ text: '搜索 结果' }), true);
});

test('frame traversal is opt-in and skips unavailable, unready and foreign documents', () => {
  const { document, read } = documentWith('');
  const denied = framed();
  let probes = 0;
  Object.defineProperty(denied, 'contentDocument', { get() { probes++; throw new Error('unavailable'); } });
  const foreign = framed('foreign');
  foreign.contentDocument.location.port = '8443';
  const loading = framed('loading');
  loading.contentDocument.readyState = 'loading';
  const empty = framed('zero size');
  empty.clientWidth = 0;
  document.body = framed('前', denied, foreign, loading, empty, framed('子页'), '后').contentDocument.body;
  const skipped = '[iframe 未读取]\n';
  assert.equal(read().data.markdown, `前\n${skipped.repeat(5)}后`);
  assert.equal(probes, 0);
  assert.equal(read({ frames: true }).data.markdown, `前\n${skipped.repeat(4)}[iframe 1]\n子页\n[/iframe 1]\n后`);
  assert.equal(probes, 1);
});

test('all frames share the depth, count and text budgets of one read', () => {
  const { document, read } = documentWith('');
  const deep = framed(framed(framed(framed('too deep'))));
  document.body = framed(deep, ...Array.from({ length: 30 }, (_, i) => framed(String(i)))).contentDocument.body;
  const bounded = read({ frames: true }).data;
  assert.equal(bounded.truncated, false);
  assert.match(bounded.markdown, /\[iframe 3\]\n\[iframe 未读取\]\n\[\/iframe 3\]/);
  assert.match(bounded.markdown, /\[iframe 32\]\n28\n\[\/iframe 32\]\n\[iframe 未读取\]$/);
  document.body = framed('a'.repeat(70_000), framed('b'.repeat(70_000)), 'end').contentDocument.body;
  const result = read({ frames: true }).data;
  assert.equal(result.truncated, true);
  assert.ok(result.markdown.endsWith('[iframe 1]'));
  const first = read({ frames: true, limit: 120000 }).data;
  assert.ok(first.nextCursor);
  assert.ok(read({ cursor: first.nextCursor }).data.markdown.endsWith('[/iframe 1]\nend'));
});
