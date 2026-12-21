#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { actions, failure, validResponse, VERSION } from '../extension/protocol.js';
import { checkDirectory, checkSocket, socketPath } from './ipc.js';
import { lineDecoder } from './protocol.js';

function send(request) {
  return new Promise(resolve => {
    const fail = code => failure(request.id, code);
    let socket;
    try {
      checkDirectory();
      if (!checkSocket()) return resolve(fail('NOT_CONNECTED'));
      socket = createConnection(socketPath);
    } catch {
      return resolve(fail('NOT_CONNECTED'));
    }
    const timer = setTimeout(() => finish(fail('TIMEOUT')), request.timeoutMs);
    function finish(response) {
      clearTimeout(timer);
      socket.destroy();
      resolve(response);
    }
    const decode = lineDecoder(response => {
      finish(validResponse(response, request) ? response : fail('INVALID_RESPONSE'));
    });
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.once('error', () => finish(fail('NOT_CONNECTED')));
    socket.once('end', () => finish(fail('NOT_CONNECTED')));
    socket.on('data', chunk => {
      try { decode(chunk); } catch { finish(fail('INVALID_RESPONSE')); }
    });
  });
}

function text(data) {
  if (data.tabs) {
    if (!data.tabs.length) return '没有可用的 HTTP(S) 标签页。';
    return data.tabs.map(({ tab, active, title, url }) =>
      `${active ? '*' : '-'} ${tab} ${JSON.stringify(title)} ${url}`).join('\n');
  }
  return `已连接 · 协议 v${VERSION} · 扩展 ${data.extensionVersion} · 全站访问：${data.siteAccess ? '已授权' : '未授权'}`;
}

const args = process.argv.slice(2);
const json = args.includes('--json');
if (json) args.splice(args.indexOf('--json'), 1);
const id = randomUUID();
const action = args[0];
const valid = args.length === 1 && actions.includes(action);
const response = valid
  ? await send({ v: VERSION, id, action, params: {}, timeoutMs: 15000 })
  : failure(id, 'INVALID_REQUEST');

if (json) console.log(JSON.stringify(response));
else if (response.ok) console.log(text(response.data));
else console.error(`${response.error.code}: ${response.error.message}`);
process.exitCode = response.ok ? 0 : valid ? 1 : 2;
