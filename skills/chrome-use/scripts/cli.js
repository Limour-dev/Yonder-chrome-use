#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { parseArgs } from 'node:util';
import { failure, localResponse, lostReply, MAX_BYTES, validRequest, VERSION } from '../assets/extension/protocol.js';
import { checkDirectory, checkSocket, socketPath } from './ipc.js';
import { lineDecoder } from './protocol.js';
import { doctor, doctorMarkdown } from './doctor.js';

function send(request) {
  const message = JSON.stringify(request);
  if (Buffer.byteLength(message) > MAX_BYTES) return failure(request.id, 'TOO_LARGE');
  if (Date.now() >= request.deadlineMs) return failure(request.id, 'TIMEOUT');
  return new Promise(resolve => {
    let sent = false;
    const fail = code => sent ? lostReply(request, code) : failure(request.id, code);
    let socket;
    try {
      checkDirectory();
      if (!checkSocket()) return resolve(fail('NOT_CONNECTED'));
      socket = createConnection(socketPath);
    } catch {
      return resolve(fail('NOT_CONNECTED'));
    }
    const timer = setTimeout(() => finish(fail('TIMEOUT')), request.deadlineMs - Date.now());
    function finish(response) {
      clearTimeout(timer);
      socket.destroy();
      resolve(Date.now() >= request.deadlineMs ? fail('TIMEOUT') : response);
    }
    const decode = lineDecoder(response => finish(localResponse(response, request)));
    socket.once('connect', () => {
      if (Date.now() >= request.deadlineMs) return finish(fail('TIMEOUT'));
      sent = true;
      socket.write(message + '\n');
    });
    socket.once('error', () => finish(fail('NOT_CONNECTED')));
    socket.once('end', () => finish(fail('NOT_CONNECTED')));
    socket.on('data', chunk => {
      try { decode(chunk); } catch { finish(fail('INVALID_RESPONSE')); }
    });
  });
}

// Compose existing v1 requests locally: a lost wait reply must never hide a
// confirmed creation or turn into an instruction to open the URL again.
async function openAndWait(request) {
  const opened = await send(request);
  if (!opened.ok) return opened;
  const { tab } = opened.data;
  const ready = await send({ ...request, id: randomUUID(), action: 'wait', tab, params: { ready: true } });
  if (!ready.ok) return { ...ready, id: request.id, error: { ...ready.error, tab } };
  return { ...ready, id: request.id };
}

function batchMarkdown({ tab, ok, data, error }, params) {
  const body = ok ? markdown(data, params) : `${error.code}: ${error.message}`;
  return `## 标签页 ${tab}\n${body}`;
}

async function queryTabs(request, tabs) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < tabs.length) {
      const index = next++;
      const tab = tabs[index];
      const { ok, data, error } = await send({ ...request, id: randomUUID(), tab });
      results[index] = ok ? { tab, ok, data } : { tab, ok, error };
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, tabs.length) }, worker));

  // Budget in input order, not completion order. Reserve 1 KiB per local
  // error plus the envelope; never slice a snapshot or its references.
  let remaining = MAX_BYTES - (tabs.length + 1) * 1024;
  for (const [i, item] of results.entries()) {
    if (!item.ok) continue;
    const bytes = Math.max(Buffer.byteLength(JSON.stringify(item)), Buffer.byteLength(batchMarkdown(item, request.params)));
    if (bytes > remaining) results[i] = { tab: item.tab, ok: false, error: failure(request.id, 'TOO_LARGE').error };
    else remaining -= bytes;
  }
  const failed = results.find(item => !item.ok);
  const response = failed ? failure(request.id, failed.error.code) : { v: VERSION, id: request.id, ok: true };
  return { ...response, data: { results } };
}

function resultMarkdown(value, indent = '') {
  if (value === null || typeof value !== 'object') {
    const text = String(value).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    return text.replaceAll('\n', '\n' + indent);
  }
  const list = Array.isArray(value);
  const entries = Object.entries(value);
  if (!entries.length) return list ? '（空列表）' : '（空对象）';
  const childIndent = indent + '  ';
  return entries.map(([key, item]) => {
    const label = list ? '-' : `- ${resultMarkdown(key, childIndent)}:`;
    const separator = item !== null && typeof item === 'object' ? '\n' + childIndent : ' ';
    return label + separator + resultMarkdown(item, childIndent);
  }).join('\n' + indent);
}

function openedTab(tab, params) {
  return `${params.active ? '前台' : '后台'}标签页 ${tab}`;
}

function markdown(data, params, action) {
  if (Object.hasOwn(data, 'result')) return resultMarkdown(data.result);
  if (data.path !== undefined) return `标签页 ${data.tab} 截图已保存到 ${JSON.stringify(data.path)}（${data.bytes} 字节）。`;
  if (data.tabs) {
    if (!data.tabs.length) return '没有可用的 HTTP(S) 标签页。';
    return data.tabs.map(({ tab, active, title, url }) =>
      `${active ? '*' : '-'} ${tab} ${JSON.stringify(title)} ${url}`).join('\n');
  }
  if (data.markdown !== undefined) {
    if (!data.markdown && (params.text || params.role || params.name)) {
      return data.truncated ? '[已截断]' : '没有匹配。';
    }
    const header = data.reset === undefined ? '' : `[${data.reset ? '完整快照' : '差异'} ${data.snapshotId}]\n`;
    const body = data.reset === false && !data.markdown ? '没有语义变化。' : data.markdown;
    if (data.nextCursor) return `${body}\n[续读：ycu read --tab ${data.tab} --cursor ${data.nextCursor}]`;
    if (data.nextCursor === null) return `${body}\n[${data.truncated ? '已达分页正文总上限，后文未读取' : '已读完'}]`;
    if (data.truncated && !data.snapshotId) {
      const frames = params.frames ? ' --frames' : '';
      return `${body}\n[已截断，可分页：ycu read --tab ${data.tab}${frames} --limit 12000]`;
    }
    return header + body + (data.truncated ? '\n[已截断]' : '');
  }
  if (data.before !== undefined) return `滚动位置 ${data.before} → ${data.after} px${data.atBoundary ? ' · 已到边界' : ''}`;
  if (data.top !== undefined) return `目标相对视口位置：左 ${data.left} px，上 ${data.top} px。`;
  if (data.requested) return `已请求${data.requested === 'back' ? '返回' : '刷新'}标签页 ${data.tab}，请核实页面结果。`;
  if (data.closed) return `标签页 ${data.tab} 已关闭。`;
  if (data.condition) return `${data.condition} 已满足 · ${data.elapsedMs} ms`;
  if (data.checked !== undefined) return `已核实：${data.checked ? '选中' : '未选中'}。`;
  if (data.matched) return params.option ? '已选中并回读匹配。' : '已填写并回读匹配。';
  if (action === 'press') return `已派发合成按键 ${params.key}，请核实页面结果。`;
  if (action === 'hover') return '已派发合成悬浮事件，请核实页面结果。';
  if (data.dispatched) return '已派发点击，请核实页面结果。';
  if (action === 'activate') return `标签页 ${data.tab} 已在所在窗口激活。`;
  if (action === 'open') return openedTab(data.tab, params);
  return `已连接 · 协议 v${VERSION} · 扩展 ${data.extensionVersion} · 全站访问：${data.siteAccess ? '已授权' : '未授权'}`;
}

function durationMs(value) {
  if (!/^\d+(ms|s)$/.test(value)) return;
  return parseInt(value, 10) * (value.endsWith('ms') ? 1 : 1000);
}

function parse(args, id) {
  const { values, positionals, tokens } = parseArgs({ args, tokens: true, allowPositionals: true, options: {
    tab: { type: 'string' }, interactive: { type: 'boolean', short: 'i' },
    tabs: { type: 'string' }, ref: { type: 'string' }, wait: { type: 'boolean' }, active: { type: 'boolean' },
    role: { type: 'string' }, name: { type: 'string' }, exact: { type: 'boolean' },
    scope: { type: 'string' }, context: { type: 'string' }, gone: { type: 'boolean' },
    frames: { type: 'boolean' }, limit: { type: 'string' }, cursor: { type: 'string' },
    ready: { type: 'boolean' }, text: { type: 'string' }, timeout: { type: 'string' },
    'url-path': { type: 'string' }, stable: { type: 'string' },
  } });
  if (tokens.filter(t => t.kind === 'option').length !== Object.keys(values).length) return;
  const batch = positionals[0] === 'batch';
  if (batch) positionals.shift();
  const [action, ...rest] = positionals;
  const { tab, tabs: list, wait, timeout, 'url-path': urlPath, stable, ...params } = values;
  if (wait && action !== 'open') return;
  if (batch !== (list !== undefined)) return;
  if (urlPath !== undefined) params.urlPath = urlPath;
  if (stable !== undefined) params.stableMs = durationMs(stable);
  const req = { v: VERSION, id, action, params, timeoutMs: 15000 };
  let tabs;
  if (batch) {
    if (!['snapshot', 'find', 'read', 'diff', 'wait'].includes(action) || tab !== undefined || params.cursor !== undefined) return;
    if (!/^\d+(,\d+){1,15}$/.test(list)) return;
    tabs = list.split(',').map(Number);
    if (new Set(tabs).size !== tabs.length) return;
  }
  if (tab !== undefined) {
    if (!/^\d+$/.test(tab)) return;
    req.tab = Number(tab);
  }
  if (timeout !== undefined) {
    if (!batch && !wait && !['wait', 'run'].includes(action)) return;
    req.timeoutMs = durationMs(timeout);
  }
  for (const key of ['limit', 'context']) {
    if (params[key] === undefined) continue;
    if (!/^\d+$/.test(params[key])) return;
    params[key] = Number(params[key]);
  }
  if (action === 'snapshot') params.interactive ??= false;
  if (action === 'screenshot') {
    if (rest.length !== 1 || !/\.(png|jpe?g)$/i.test(rest[0])) return;
    params.format = /\.png$/i.test(rest[0]) ? 'png' : 'jpeg';
    return validRequest(req) ? { request: req, output: rest[0] } : undefined;
  }
  const keys = action === 'open' ? ['url'] : action === 'fill' ? ['ref', 'text']
    : action === 'select' ? ['ref', 'option']
    : action === 'press' ? ['ref', 'key']
    : ['click', 'check', 'uncheck', 'hover'].includes(action) ? ['ref']
    : action === 'scroll' && params.ref === undefined ? ['direction'] : action === 'run' ? ['code'] : [];
  if (keys.length !== rest.length) return;
  for (const [i, key] of keys.entries()) {
    if (Object.hasOwn(params, key)) return;
    params[key] = rest[i];
  }
  if (tabs) {
    if (!tabs.every(tab => validRequest({ ...req, tab }))) return;
    return { request: req, tabs };
  }
  return validRequest(req) ? { request: req, wait } : undefined;
}

// Replace the local positional argument with source only after validating the target and options.
function loadScript(params) {
  const fd = openSync(params.code, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size) return 'SCRIPT_FILE_ERROR';
    if (stat.size > MAX_BYTES) return 'TOO_LARGE';
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== bytes.length) return 'SCRIPT_FILE_ERROR';
    params.code = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!params.code.trim()) return 'SCRIPT_FILE_ERROR';
  } finally {
    closeSync(fd);
  }
}

function saveScreenshot(response, output, format) {
  const { tab, image } = response.data;
  const bytes = Buffer.from(image, 'base64');
  const fd = openSync(output, 'wx', 0o600);
  try {
    try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
  } catch (error) {
    unlinkSync(output);
    throw error;
  }
  return { ...response, data: { tab, path: output, format, bytes: bytes.length } };
}

const start = Date.now();
const args = process.argv.slice(2);
const flag = args.indexOf('--json');
const json = flag >= 0 && (!args.includes('--') || flag < args.indexOf('--'));
if (json) args.splice(flag, 1);
const id = randomUUID();
let request, output, wait, tabs;
try { ({ request, output, wait, tabs } = parse(args, id) ?? {}); } catch { /* Never echo invalid arguments. */ }
if (request) request.deadlineMs = start + request.timeoutMs;
let fileError;
if (request?.action === 'run') {
  try { fileError = loadScript(request.params); } catch { fileError = 'SCRIPT_FILE_ERROR'; }
}
let response = !request ? failure(id, 'INVALID_REQUEST')
  : fileError ? failure(id, fileError)
  : request.action === 'doctor' ? await doctor(request, send)
  : tabs ? await queryTabs(request, tabs)
  : wait ? await openAndWait(request)
  : await send(request);
if (response.ok && request.action === 'screenshot') {
  try { response = saveScreenshot(response, output, request.params.format); }
  catch { response = failure(id, 'SCREENSHOT_FILE_ERROR'); }
}

if (json) console.log(JSON.stringify(response));
else if (request?.action === 'doctor') console.log(doctorMarkdown(response));
else if (tabs) console.log(response.data.results.map(item => batchMarkdown(item, request.params)).join('\n\n'));
else if (wait && response.ok) console.log(`${openedTab(response.data.tab, request.params)} · ${markdown(response.data, request.params)}`);
else if (response.error?.tab !== undefined) console.error(`${response.error.code}: ${openedTab(response.error.tab, request.params)} 已创建，等待失败。${response.error.message}`);
else if (response.ok) console.log(markdown(response.data, request.params, request.action));
else console.error(`${response.error.code}: ${response.error.message}`);
process.exitCode = response.ok ? 0 : (!request || fileError === 'SCRIPT_FILE_ERROR' ? 2 : 1);
