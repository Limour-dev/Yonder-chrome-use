import test from 'node:test';
import assert from 'node:assert/strict';
import { lineDecoder, nativeDecoder, nativeFrame } from '../src/protocol.js';
import { failure, lostReply, MAX_BYTES, validRequest, validResponse } from '../extension/protocol.js';

const req = { v: 1, id: 'r1', action: 'tabs', params: {}, timeoutMs: 1000 };
const message = { title: '检索\n🦊' };

test('native lengths count UTF-8 bytes in machine order; handle fragmented and coalesced frames', () => {
  const frame = nativeFrame(message);
  assert.equal(frame.readUInt8(4), 123);
  assert.deepEqual(frame.subarray(0, 4), Buffer.from(new Uint32Array([Buffer.byteLength(JSON.stringify(message))]).buffer));
  const messages = [];
  const decode = nativeDecoder(m => messages.push(m));
  for (const byte of frame) decode(Buffer.from([byte]));
  decode(Buffer.concat([frame, nativeFrame(req), frame]));
  assert.deepEqual(messages, [message, message, req, message]);
});

test('invalid native lengths, UTF-8, JSON and excessive payloads fail before dispatch', () => {
  const decode = () => nativeDecoder(assert.fail);
  assert.throws(() => decode()(Buffer.alloc(4)), SyntaxError);
  assert.throws(() => decode()(Buffer.alloc(4, 255)), { code: 'TOO_LARGE' });
  const malformed = nativeFrame('x');
  malformed[5] = 255;
  assert.throws(() => decode()(malformed), TypeError);
  malformed[5] = 10;
  assert.throws(() => decode()(malformed), SyntaxError);
  assert.equal(nativeFrame('x'.repeat(MAX_BYTES - 2)).length, MAX_BYTES + 4);
  assert.throws(() => nativeFrame('x'.repeat(MAX_BYTES - 1)), { code: 'TOO_LARGE' });
});

test('NDJSON waits for newline and dispatches only the first line', () => {
  const messages = [];
  const decode = lineDecoder(m => messages.push(m));
  for (const byte of Buffer.from(JSON.stringify(message))) decode(Buffer.from([byte]));
  assert.equal(messages.length, 0);
  decode(Buffer.from('\n{}\n'));
  decode(Buffer.from('{}\n'));
  assert.deepEqual(messages, [message]);
  assert.throws(() => lineDecoder(assert.fail)(Buffer.alloc(MAX_BYTES + 1)), { code: 'TOO_LARGE' });
});

test('doctor accepts only the tri-state capability report; status stays unchanged', () => {
  const probe = { ...req, action: 'doctor' };
  assert.ok(validRequest(probe));
  assert.ok(!validRequest({ ...probe, tab: 42 }));
  assert.ok(!validRequest({ ...probe, params: { ready: true } }));
  const data = { extensionId: 'a'.repeat(32), extensionVersion: '1.0', siteAccess: null,
    userScripts: true, visibleScreenshot: false, backgroundScreenshot: null };
  const reply = { v: 1, id: req.id, ok: true, data };
  assert.ok(validResponse(reply, probe));
  assert.ok(!validResponse(reply, { ...probe, action: 'status' }));
  for (const patch of [{ extensionId: '*' }, { extensionVersion: '\n' }, { userScripts: 0 }, { extra: true }]) {
    assert.ok(!validResponse({ ...reply, data: { ...data, ...patch } }, probe));
  }
});

test('request and response fields are checked per action', () => {
  assert.ok(validRequest(req));
  for (const bad of [{ v: 2 }, { id: '' }, { id: 1 }, { timeoutMs: 0 }, { timeoutMs: 60001 },
    { params: [] }, { params: { value: 1 } }, { tab: 2 }, { action: 'eval' }]) {
    assert.equal(validRequest({ ...req, ...bad }), false);
  }
  for (const deadlineMs of [null, false, 0, -1, 1.5, '123', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(validRequest({ ...req, deadlineMs }), false);
  }
  assert.ok(validRequest({ ...req, deadlineMs: Date.now() }));
  const res = { v: 1, id: req.id, ok: true, data: { tabs: [] } };
  assert.ok(validResponse(res, req));
  assert.equal(validResponse(res, { ...req, action: 'status' }), false);
  assert.equal(validResponse({ ...res, id: 'other' }, req), false);
  assert.equal(validResponse({ ...res, error: {} }, req), false);
  const tab = { tab: 1, title: 'test', active: true, url: 'https://example.org/?token=a' };
  assert.equal(validResponse({ ...res, data: { tabs: [tab] } }, req), false);
});

test('stable v1 error codes round-trip and only writes map a lost reply to an unknown outcome', () => {
  const codes = [
    'INVALID_REQUEST', 'INVALID_RESPONSE', 'NOT_CONNECTED', 'PERMISSION_DENIED', 'TOO_LARGE', 'DOM_LIMIT',
    'SCREENSHOT_DISABLED', 'BACKGROUND_CAPTURE_DISABLED', 'SCREENSHOT_FAILED', 'SCREENSHOT_FILE_ERROR',
    'SCRIPT_FILE_ERROR', 'USER_SCRIPTS_DISABLED', 'SCRIPT_ERROR', 'INVALID_RESULT', 'TIMEOUT', 'BUSY',
    'BROWSER_ERROR', 'TAB_GONE', 'ACTIVE_TAB', 'RESTRICTED_PAGE', 'STALE_REF', 'INVALID_SCOPE', 'STALE_CURSOR',
    'NO_BACK_ENTRY', 'UNSUPPORTED_ACTION', 'VALUE_MISMATCH', 'OUTCOME_UNKNOWN',
  ];
  for (const code of codes) {
    const reply = failure(req.id, code);
    assert.equal(reply.error.code, code);
    assert.ok(validResponse(reply, req), code);
  }
  // A CLI report is not a Native Messaging reply.
  assert.ok(!validResponse({ ...failure(req.id, 'TIMEOUT'), error: { code: 'DOCTOR_FAILED', message: '' } }, req));
  for (const action of ['doctor', 'status', 'tabs', 'find', 'read', 'snapshot', 'diff', 'wait', 'screenshot']) {
    assert.equal(lostReply({ ...req, action }, 'TIMEOUT').error.code, 'TIMEOUT', action);
  }
  for (const action of ['open', 'activate', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'click', 'scroll',
    'run', 'back', 'reload', 'close']) {
    assert.equal(lostReply({ ...req, action }, 'TIMEOUT').error.code, 'OUTCOME_UNKNOWN', action);
  }
});

test('error text can change, but code, types, envelope and request identity must match', () => {
  const error = { code: 'TAB_GONE', message: 'No such tab' };
  const res = { v: 1, id: req.id, ok: false, error };
  assert.ok(validResponse(res, req));
  for (const bad of [{ v: 2 }, { id: 'other' }, { ok: 0 }, { data: {} }, { error: null },
    { error: { ...error, code: 'UNKNOWN' } }, { error: { ...error, code: 'constructor' } },
    { error: { ...error, code: 42 } }, { error: { ...error, message: false } },
    { error: { code: error.code } }, { error: { ...error, extra: true } }]) {
    assert.equal(validResponse({ ...res, ...bad }, req), false);
  }
});

test('find, scoped snapshots and waits reject ambiguous filters and mismatched results', () => {
  const page = (action, params) => ({ ...req, action, params, tab: 1 });
  for (const action of ['find', 'wait']) {
    for (const params of [{ role: 'button' }, { name: '搜索' }, { role: 'link', name: '详情', exact: true }]) {
      assert.ok(validRequest(page(action, params)));
    }
    for (const params of [{}, { role: 'unknown' }, { name: ' ' }, { role: 'button', exact: true },
      { name: 'a', exact: false }, { name: 'x', text: 'x' }, { text: 'x', exact: true }, { role: 'button', gone: true }]) {
      assert.equal(validRequest(page(action, params)), false);
    }
  }
  for (const context of [0, 50, -1, 51, 1.5, '1', null]) {
    assert.equal(validRequest(page('find', { text: '商品', context })), context === 0 || context === 50);
  }
  for (const scope of ['main', '.card', '#item-1', '', '#', '[value]', 'main,body', 'form:has(input)', 'a b', 1]) {
    assert.equal(validRequest(page('snapshot', { scope, interactive: true })), ['main', '.card', '#item-1'].includes(scope));
  }
  const response = data => ({ v: 1, id: req.id, ok: true, data: { tab: 1, ...data } });
  const text = page('find', { text: 'a' });
  const controls = page('find', { name: 'a' });
  const result = { markdown: '', truncated: false };
  assert.ok(validResponse(response(result), text));
  assert.ok(!validResponse(response(result), controls));
  result.snapshotId = 's1';
  assert.ok(validResponse(response(result), controls));
  assert.ok(!validResponse(response(result), text));
  for (const [params, condition] of [[{ text: '加载中', gone: true }, 'gone'], [{ name: '搜索' }, 'control']]) {
    const wait = page('wait', params);
    assert.ok(validRequest(wait));
    assert.ok(validResponse(response({ condition, elapsedMs: 5 }), wait));
    assert.ok(!validResponse(response({ condition: 'text', elapsedMs: 5 }), wait));
  }
});

test('path and stability waits take one condition and validate elapsed time', () => {
  const wait = params => ({ ...req, action: 'wait', tab: 1, params });
  for (const urlPath of ['/', '/results', '/%E6%90%9C%20a%2Fb']) assert.ok(validRequest(wait({ urlPath })));
  for (const urlPath of [null, '', 'results', '//host', '/a/../b', '/x?y', '/x#y', '/a b', '/a\\b', 'https://host/a']) {
    assert.ok(!validRequest(wait({ urlPath })));
  }
  for (const stableMs of [1, 500, 60000]) assert.ok(validRequest(wait({ stableMs })));
  for (const stableMs of [0, -1, 1.5, 60001, '500', null]) assert.ok(!validRequest(wait({ stableMs })));
  for (const params of [{ urlPath: '/', stableMs: 1 }, { urlPath: '/', gone: true }, { text: 'x', stableMs: 1 }]) {
    assert.ok(!validRequest(wait(params)));
  }
  const result = (condition, elapsedMs) => ({ v: 1, id: req.id, ok: true, data: { tab: 1, condition, elapsedMs } });
  assert.ok(validResponse(result('urlPath', 0), wait({ urlPath: '/' })));
  assert.ok(!validResponse(result('urlPath', 500), wait({ stableMs: 500 })));
  assert.ok(!validResponse(result('stable', 499), wait({ stableMs: 500 })));
  assert.ok(validResponse(result('stable', 500), wait({ stableMs: 500 })));
});

test('page request schemas require explicit targets, bounded waits and safe open URLs', () => {
  const ref = '@s7:e1';
  for (const [action, params, data] of [
    ['snapshot', { interactive: false }, { snapshotId: 's7', markdown: '', truncated: false }],
    ['screenshot', { format: 'png' }, { image: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
    ['read', {}, { markdown: '正文', truncated: true }],
    ['read', { frames: true }, { markdown: '[iframe 未读取]', truncated: false }],
    ['read', { frames: true, limit: 8 }, { markdown: '正文', truncated: false, nextCursor: null }],
    ['read', { limit: 2 }, { markdown: '🚀', truncated: true, nextCursor: 'c' + '1'.repeat(32) }],
    ['read', { cursor: 'c' + '1'.repeat(32) }, { markdown: '末尾', truncated: false, nextCursor: null }],
    ['diff', {}, { snapshotId: 's8', markdown: '', truncated: false, reset: false }],
    ['scroll', { direction: 'down' }, { before: 0, after: 45.5, atBoundary: true }],
    ['scroll', { ref }, { left: 0, top: -2.5 }],
    ['hover', { ref }, { dispatched: true }],
    ...['Enter', 'Escape', 'ArrowUp', 'ArrowDown'].map(key => ['press', { ref, key }, { dispatched: true }]),
    ['activate', {}, { active: true }],
    ['back', {}, { requested: 'back' }],
    ['reload', {}, { requested: 'reload' }],
    ['close', {}, { closed: true }],
    ['wait', { ready: true }, { condition: 'ready', elapsedMs: 15 }],
    ['wait', { text: '你好' }, { condition: 'text', elapsedMs: 100 }],
    ['fill', { ref, text: '' }, { matched: true }],
    ['select', { ref, option: 'o2' }, { matched: true }],
    ['check', { ref }, { checked: true }],
    ['uncheck', { ref }, { checked: false }],
    ['click', { ref }, { dispatched: true }],
    ['run', { code: 'return await Promise.resolve(1);' }, { result: { values: [null, false, 1, '页'] } }],
  ]) {
    const request = { ...req, action, params, tab: 7 };
    assert.ok(validRequest(request));
    for (const tab of [null, '7', 1.5, -1, 2 ** 32]) assert.ok(!validRequest({ ...request, tab }));
    assert.ok(!validRequest({ ...req, action, params }));
    assert.ok(!validRequest({ ...request, params: { ...params, extra: 1 } }));
    const response = { v: 1, id: req.id, ok: true, data: { tab: 7, ...data } };
    assert.ok(validResponse(response, request));
    assert.ok(!validResponse(response, { ...request, tab: 8 }));
    assert.ok(!validResponse({ ...response, data: { ...response.data, text: 'echo' } }, request));
  }
  const wait = { ...req, tab: 1, action: 'wait' };
  for (const params of [{}, { ready: false }, { text: ' ' }, { ready: true, text: 'x' }]) {
    assert.ok(!validRequest({ ...wait, params }));
  }
  for (const action of ['click', 'check', 'uncheck', 'scroll', 'hover']) {
    assert.ok(!validRequest({ ...wait, action, params: { ref: 'button' } }));
  }
  for (const key of ['', 'Tab', 'enter', 'ArrowLeft', ['Enter'], null]) {
    assert.ok(!validRequest({ ...wait, action: 'press', params: { ref, key } }));
  }
  assert.ok(!validRequest({ ...wait, action: 'scroll', params: { ref, direction: 'up' } }));
  const position = { v: 1, id: req.id, ok: true, data: { tab: 1, left: 0, top: 2 } };
  assert.ok(!validResponse(position, { ...wait, action: 'scroll', params: { direction: 'down' } }));
  assert.ok(!validResponse({ ...position, data: { ...position.data, top: Infinity } },
    { ...wait, action: 'scroll', params: { ref } }));
  for (const action of ['check', 'uncheck']) {
    const request = { ...wait, action, params: { ref } };
    for (const checked of [action !== 'check', null, 0, 'false']) {
      assert.ok(!validResponse({ v: 1, id: req.id, ok: true, data: { tab: 1, checked } }, request));
    }
  }
  for (const option of [null, 1, 'o0', 'o01', 'o1000', 'o1\n', '1', '名称']) {
    assert.ok(!validRequest({ ...wait, action: 'select', params: { ref, option } }));
  }
  const open = url => ({ ...req, action: 'open', params: { url } });
  assert.ok(validRequest(open('https://example.org/?q=中文#test')));
  const foreground = { ...req, action: 'open', params: { url: 'https://example.org/', active: true } };
  assert.ok(validRequest(foreground));
  assert.ok(!validRequest({ ...foreground, tab: 1 }));
  assert.ok(!validRequest({ ...foreground, params: { url: 'chrome://settings', active: true } }));
  for (const active of [false, 1, 'true', null]) {
    assert.ok(!validRequest({ ...foreground, params: { ...foreground.params, active } }));
    assert.ok(!validResponse({ v: 1, id: req.id, ok: true, data: { tab: 1, active } }, { ...req, action: 'activate', tab: 1 }));
  }
  for (const url of [null, 'example.org', 'file:///tmp', 'javascript:void(0)', 'chrome://settings',
    'https://user:pass@host/', 'https://chromewebstore.google.com/', 'https://chrome.google.com/webstore']) {
    assert.ok(!validRequest(open(url)));
  }
});

test('screenshots accept no file path or arbitrary debugger options on the wire', () => {
  const shot = { ...req, tab: 7, action: 'screenshot', params: { format: 'jpeg' } };
  assert.ok(validRequest(shot));
  for (const params of [{}, { format: 'gif' }, { format: 'png', path: '/tmp/x' }, { format: 'png', method: 'Page.enable' }]) {
    assert.ok(!validRequest({ ...shot, params }));
  }
  for (const image of [null, '', 'not an image', '////', '/9j/AAAA', '/9j/!!!!/9k=', 'AAAA'.repeat(MAX_BYTES / 4 + 1)]) {
    assert.ok(!validResponse({ v: 1, id: req.id, ok: true, data: { tab: 7, image } }, shot));
  }
});

test('run only accepts source code and a bounded JSON result', () => {
  const run = { ...req, tab: 1, action: 'run', params: { code: 'return null;' } };
  for (const params of [{}, { path: '/tmp/test.js' }, { code: 3 }, { code: '  ' }]) {
    assert.ok(!validRequest({ ...run, params }));
  }
  const valid = result => validResponse({ v: 1, id: req.id, ok: true, data: { tab: 1, result } }, run);
  for (const result of [null, false, 0, '', { tab: 2, error: 'anything' }]) assert.ok(valid(result));
  let deep = null;
  for (let i = 0; i < 64; i++) deep = [deep];
  assert.ok(valid(deep));
  for (const result of [undefined, 1n, [Infinity], { bad: NaN }, [deep]]) {
    assert.ok(!valid(result));
  }
});

test('paged reads validate limits, cursors and progress independently of legacy reads', () => {
  const cursor = 'c' + 'f'.repeat(32);
  const read = { ...req, tab: 1, action: 'read', params: { limit: 2 } };
  for (const params of [{ limit: 1 }, { limit: 120001 }, { limit: '10' }, { limit: 5.5 }, { cursor, limit: 10 },
    { frames: false }, { frames: 'true' }, { frames: true, limit: 1 }, { frames: true, cursor },
    { cursor: null }, { cursor: 'c7' }, { cursor: cursor + 'a' }, { cursor: cursor.slice(1) + ';' }]) {
    assert.equal(validRequest({ ...read, params }), false);
  }
  const valid = (fields, params = read.params) => validResponse({ v: 1, id: req.id, ok: true,
    data: { tab: 1, markdown: '页', truncated: true, ...fields } }, { ...read, params });
  assert.ok(valid({ nextCursor: cursor }));
  assert.ok(valid({ nextCursor: null })); // Total budget exhausted.
  assert.ok(valid({ nextCursor: null, markdown: '', truncated: false }));
  for (const fields of [{}, { nextCursor: 'bad' }, { nextCursor: cursor, truncated: false },
    { nextCursor: cursor, markdown: 'abc' }, { nextCursor: cursor, markdown: '' }]) assert.ok(!valid(fields));
  assert.ok(!valid({ nextCursor: cursor }, { cursor }));
  assert.ok(!valid({ nextCursor: cursor }, {}));
  for (const params of [{}, { frames: true }]) {
    assert.ok(valid({ markdown: '文'.repeat(120000) }, params));
    assert.ok(!valid({ markdown: '文'.repeat(120001) }, params));
  }
});
