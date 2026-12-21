import { createServer } from 'node:net';
import { failure, lostReply, validRequest, validResponse } from '../assets/extension/protocol.js';
import { listen } from './ipc.js';
import { lineDecoder, nativeDecoder, nativeFrame } from './protocol.js';

const pending = new Map();
const seen = new Set();
// Retire an idle port instead of forgetting IDs that might still get late replies.
const maxIds = 65536;
const clients = new Set();
const server = createServer(accept);
server.maxConnections = 64;
let stopping = false;
let unpublish;

function accept(socket) {
  clients.add(socket);
  let request;
  let timer = setTimeout(() => socket.destroy(), 5000);
  function release() {
    clearTimeout(timer);
    if (request) pending.delete(request.id);
  }
  function finish(response) {
    release();
    socket.end(JSON.stringify(response) + '\n');
    socket.setTimeout(1000, () => socket.destroy());
  }
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    release();
    clients.delete(socket);
    if (!clients.size && seen.size >= maxIds) stop();
  });
  const decode = lineDecoder(req => {
    if (!validRequest(req) || seen.has(req.id)) return finish(failure(req?.id, 'INVALID_REQUEST'));
    if (seen.size >= maxIds || process.stdout.writableNeedDrain) return finish(failure(req.id, 'BUSY'));
    const frame = nativeFrame(req);
    request = req;
    seen.add(req.id);
    clearTimeout(timer);
    timer = setTimeout(() => finish(lostReply(req, 'TIMEOUT')), req.timeoutMs);
    pending.set(req.id, { req, finish });
    process.stdout.write(frame);
  });
  socket.on('data', chunk => {
    try {
      decode(chunk);
    } catch (error) {
      socket.pause();
      finish(failure(null, error.code === 'TOO_LARGE' ? 'TOO_LARGE' : 'INVALID_REQUEST'));
    }
  });
}

const decodeNative = nativeDecoder(response => {
  const call = pending.get(response?.id);
  if (!call) return; // Late, disconnected or already answered.
  call.finish(validResponse(response, call.req) ? response : lostReply(call.req, 'INVALID_RESPONSE'));
});

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  process.stdin.destroy();
  server.close();
  unpublish?.();
  for (const { req, finish } of pending.values()) finish(lostReply(req, 'NOT_CONNECTED'));
  for (const socket of clients) if (!socket.writableEnded) socket.destroy();
  // Never stay alive for blocked stdio or a client that stopped reading.
  setTimeout(() => process.exit(code), 1000).unref();
}

try {
  unpublish = await listen(server);
  server.on('error', () => stop(1));
  process.on('SIGTERM', () => stop());
  process.on('SIGINT', () => stop());
  process.stdout.on('error', () => stop(1));
  process.stdin.on('error', () => stop(1));
  process.stdin.on('end', () => stop());
  process.stdin.on('data', chunk => {
    try { decodeNative(chunk); } catch { stop(1); }
  });
} catch {
  console.error('Yonder Chrome: 无法启动 Native Host，请检查 ~/.ycu 权限及其他实例。');
  stop(1);
}
