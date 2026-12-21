import test from 'node:test';
import assert from 'node:assert/strict';
import { lineDecoder, nativeDecoder, nativeFrame } from '../src/protocol.js';
import { MAX_BYTES, validRequest, validResponse } from '../extension/protocol.js';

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

test('request and response fields are checked per action', () => {
  assert.ok(validRequest(req));
  for (const bad of [{ v: 2 }, { id: '' }, { id: 1 }, { timeoutMs: 0 }, { timeoutMs: 60001 },
    { params: [] }, { params: { value: 1 } }, { tab: 2 }, { action: 'eval' }]) {
    assert.equal(validRequest({ ...req, ...bad }), false);
  }
  const res = { v: 1, id: req.id, ok: true, data: { tabs: [] } };
  assert.ok(validResponse(res, req));
  assert.equal(validResponse(res, { ...req, action: 'status' }), false);
  assert.equal(validResponse({ ...res, id: 'other' }, req), false);
  assert.equal(validResponse({ ...res, error: {} }, req), false);
  const tab = { tab: 1, title: 'test', active: true, url: 'https://example.org/?token=a' };
  assert.equal(validResponse({ ...res, data: { tabs: [tab] } }, req), false);
});
