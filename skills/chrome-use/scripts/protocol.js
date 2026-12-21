import { endianness } from 'node:os';
import { MAX_BYTES } from '../assets/extension/protocol.js';

const littleEndian = endianness() === 'LE';
const utf8 = new TextDecoder('utf-8', { fatal: true });

function checkLength(length) {
  if (length > MAX_BYTES) throw Object.assign(new RangeError(), { code: 'TOO_LARGE' });
  if (!length) throw new SyntaxError('Empty message');
}

export function nativeFrame(message) {
  const json = JSON.stringify(message);
  const length = Buffer.byteLength(json);
  checkLength(length);
  const frame = Buffer.allocUnsafe(length + 4);
  new DataView(frame.buffer, frame.byteOffset).setUint32(0, length, littleEndian);
  frame.write(json, 4);
  return frame;
}

// Keep partial headers and payloads separate. Validate before allocating a payload.
export function nativeDecoder(receive) {
  const header = Buffer.alloc(4);
  let target = header;
  let used = 0;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      const count = chunk.copy(target, used, offset);
      offset += count;
      used += count;
      if (used !== target.length) continue;
      used = 0;
      if (target === header) {
        const length = new DataView(header.buffer, header.byteOffset).getUint32(0, littleEndian);
        checkLength(length);
        target = Buffer.allocUnsafe(length);
      } else {
        const message = JSON.parse(utf8.decode(target));
        target = header;
        receive(message);
      }
    }
  };
}

// Exactly one NDJSON message per local connection. Never dispatch a second request.
export function lineDecoder(receive) {
  const chunks = [];
  let size = 0;
  let done = false;
  return chunk => {
    if (done) return;
    const end = chunk.indexOf(10);
    const part = end < 0 ? chunk : chunk.subarray(0, end);
    size += part.length;
    checkLength(size);
    chunks.push(part);
    if (end < 0) return;
    done = true;
    receive(JSON.parse(utf8.decode(Buffer.concat(chunks, size))));
  };
}
