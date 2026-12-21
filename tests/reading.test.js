import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the isolated-world scripts with a single, mutable text node.
function documentWith(data) {
  const events = {};
  let now = 0;
  const body = { nodeType: 3, data };
  const location = { href: 'https://example.org/' };
  const context = {
    location, crypto, Node: { TEXT_NODE: 3 }, Date: { now: () => now },
    document: { body, querySelectorAll: () => [] },
    addEventListener(name, handler) { events[name] = handler; },
    navigation: { addEventListener(name, handler) { events[name] = handler; } },
    setTimeout() {}, clearTimeout() {},
  };
  for (const file of ['semantic', 'index']) {
    const path = new URL(`../extension/content/${file}.js`, import.meta.url);
    runInNewContext(readFileSync(path, 'utf8'), context);
  }
  const read = (params = {}) => context.ycu('read', params, location.href, now + 1000);
  return { body, location, events, read, expire() { now += 300_000; } };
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
