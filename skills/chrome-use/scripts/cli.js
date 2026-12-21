#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { parseArgs } from 'node:util';
import { failure, localResponse, lostReply, MAX_BYTES, validRequest, VERSION } from '../assets/extension/protocol.js';
import { checkDirectory, checkSocket, socketPath } from './ipc.js';
import { lineDecoder } from './protocol.js';
import { doctor, doctorMarkdown, versionStatus } from './doctor.js';
import { help, syntax, usageError } from './usage.js';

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

// One read-only probe for the entire command, never a replay of the rejected action.
async function explainRejection(request, response) {
  const errors = [response, ...(response.data?.results ?? [])]
    .map(item => item.error).filter(error => error?.code === 'INVALID_REQUEST');
  if (!errors.length) return;
  const now = Date.now();
  const timeoutMs = Math.min(1000, request.deadlineMs - now);
  let running;
  if (timeoutMs > 0 && !['status', 'doctor'].includes(request.action)) {
    const reply = await send({ v: VERSION, id: randomUUID(), action: 'status', params: {}, timeoutMs,
      deadlineMs: now + timeoutMs });
    running = reply.data?.extensionVersion;
  }
  const message = `参数已通过本地校验，但 Host 或扩展拒绝了请求。${versionStatus(running)}`;
  for (const error of errors) error.message = message;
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
    const lines = data.tabs.map(({ tab, active, title, url }) =>
      `${active ? '*' : '-'} ${tab} ${JSON.stringify(title)} ${url}`);
    if (!lines.length) lines.push('没有可用的 HTTP(S) 标签页。');
    if (!data.tabs.some(tab => tab.active)) lines.push('[当前无可用的 HTTP(S) 活动页，无法记录原活动页用于切回。]');
    return lines.join('\n');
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
  return `已连接 · 协议 v${VERSION} · ${versionStatus(data.extensionVersion)} · 全站访问：${data.siteAccess ? '已授权' : '未授权'}`;
}

function durationMs(value) {
  if (!/^\d+(ms|s)$/.test(value)) return;
  return parseInt(value, 10) * (value.endsWith('ms') ? 1 : 1000);
}

function parse(args, id) {
  const options = {
    tab: { type: 'string' }, interactive: { type: 'boolean', short: 'i' },
    tabs: { type: 'string' }, ref: { type: 'string' }, wait: { type: 'boolean' }, active: { type: 'boolean' },
    role: { type: 'string' }, name: { type: 'string' }, exact: { type: 'boolean' },
    scope: { type: 'string' }, context: { type: 'string' }, gone: { type: 'boolean' },
    frames: { type: 'boolean' }, limit: { type: 'string' }, cursor: { type: 'string' },
    ready: { type: 'boolean' }, text: { type: 'string' }, timeout: { type: 'string' },
    'url-path': { type: 'string' }, stable: { type: 'string' },
  };
  let parsed;
  try { parsed = parseArgs({ args, tokens: true, allowPositionals: true, options }); }
  catch (error) {
    // Only mention names from our schema: parser diagnostics can include private values.
    const key = Object.keys(options).find(name => error.message.startsWith(`Option '--${name}'`) || error.message.startsWith(`Option '--${name} `));
    if (key) return usageError(null, options[key].type === 'string' ? `--${key} 缺少有效值。` : `--${key} 不接受值。`);
    return usageError(null, '未知选项或选项格式不正确。');
  }
  const { values, positionals, tokens } = parsed;
  const batch = positionals[0] === 'batch';
  if (batch) positionals.shift();
  const [action, ...rest] = positionals;
  const invalid = reason => usageError(batch ? 'batch' : action, reason);
  if (!Object.hasOwn(syntax, action) || action === 'batch') return invalid(action ? '未知命令。' : '缺少命令。');
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) return invalid(`重复选项 --${token.name}。`);
    seen.add(token.name);
  }
  const { tab, tabs: list, wait, timeout, 'url-path': urlPath, stable, ...params } = values;
  if (wait && action !== 'open') return invalid('--wait 仅用于 open。');
  if (batch && list === undefined) return invalid('缺少 --tabs。');
  if (!batch && list !== undefined) return invalid('--tabs 仅用于 batch。');
  if (urlPath !== undefined) params.urlPath = urlPath;
  if (stable !== undefined) params.stableMs = durationMs(stable);
  const req = { v: VERSION, id, action, params, timeoutMs: 15000 };
  let tabs;
  if (batch) {
    if (!['snapshot', 'find', 'read', 'diff', 'wait'].includes(action)) return invalid('不支持该批量命令。');
    if (tab !== undefined || params.cursor !== undefined) return invalid('batch --tabs 不能与 --tab 或 --cursor 同用。');
    if (!/^\d+(,\d+){1,15}$/.test(list)) return invalid('--tabs 需要 2–16 个逗号分隔的标签页 ID。');
    tabs = list.split(',').map(Number);
    if (new Set(tabs).size !== tabs.length) return invalid('--tabs 中的 ID 不能重复。');
  } else if (['status', 'doctor', 'tabs', 'open'].includes(action)) {
    if (tab !== undefined) return invalid('该命令不接受 --tab。');
  } else {
    if (tab === undefined) return invalid('缺少 --tab ID。');
    if (!/^\d+$/.test(tab)) return invalid('--tab 需要十进制标签页 ID。');
    req.tab = Number(tab);
  }
  if (timeout !== undefined) {
    if (!batch && !wait && !['wait', 'run'].includes(action)) return invalid('--timeout 仅用于 wait、run、open --wait 或 batch。');
    req.timeoutMs = durationMs(timeout);
    if (!req.timeoutMs || req.timeoutMs > 60000) return invalid('--timeout 需为 1ms–60s。');
  }
  if (action === 'read' && params.cursor !== undefined && (params.limit !== undefined || params.frames)) {
    return invalid('--cursor 不能与 --limit 或 --frames 同用；续读沿用首次分页设置。');
  }
  if (action === 'find' || action === 'wait') {
    const control = params.role !== undefined || params.name !== undefined;
    const count = [control, params.text !== undefined, params.ready, urlPath !== undefined, stable !== undefined].filter(Boolean).length;
    if (count > 1) return invalid('条件冲突：--role/--name、--text、--ready、--url-path、--stable 只能选一组。');
    if (params.exact && params.name === undefined) return invalid('--exact 缺少 --name。');
    if (params.context !== undefined && params.text === undefined) return invalid('--context 缺少 --text。');
    if (params.gone && params.text === undefined) return invalid('--gone 缺少 --text。');
    if (!count) return invalid(action === 'find' ? '缺少 --text、--role 或 --name。' : '缺少等待条件。');
  }
  for (const key of ['limit', 'context']) {
    if (params[key] === undefined) continue;
    if (!/^\d+$/.test(params[key])) return invalid(`--${key} 需要非负整数。`);
    params[key] = Number(params[key]);
  }
  if (action === 'snapshot') params.interactive ??= false;
  let output;
  if (action === 'screenshot') {
    if (rest.length !== 1 || !/\.(png|jpe?g)$/i.test(rest[0])) return invalid('需指定一个 .png、.jpg 或 .jpeg 输出文件。');
    output = rest.pop();
    params.format = /\.png$/i.test(output) ? 'png' : 'jpeg';
  }
  const keys = action === 'open' ? ['url'] : action === 'fill' ? ['ref', 'text']
    : action === 'select' ? ['ref', 'option']
    : action === 'press' ? ['ref', 'key']
    : ['click', 'check', 'uncheck', 'hover'].includes(action) ? ['ref']
    : action === 'scroll' && params.ref === undefined ? ['direction'] : action === 'run' ? ['code'] : [];
  if (rest.length < keys.length) {
    const missing = keys[rest.length];
    return invalid(`缺少位置参数 ${missing === 'code' ? 'FILE' : missing.toUpperCase()}。`);
  }
  if (rest.length > keys.length) return invalid('位置参数过多或与选项冲突。');
  for (const [i, key] of keys.entries()) {
    if (Object.hasOwn(params, key)) return invalid(`--${key} 与位置参数冲突。`);
    params[key] = rest[i];
  }
  if (tabs ? !tabs.every(tab => validRequest({ ...req, tab })) : !validRequest(req)) {
    return invalid('参数格式、范围或组合不正确。');
  }
  return { request: req, wait, output, tabs };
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
const showHelp = args.length === 1 && ['help', '--help', '-h'].includes(args[0]);
const { request, output, wait, tabs, message } = showHelp ? {} : parse(args, id);
if (request) request.deadlineMs = start + request.timeoutMs;
let fileError;
if (request?.action === 'run') {
  try { fileError = loadScript(request.params); } catch { fileError = 'SCRIPT_FILE_ERROR'; }
}
let response = showHelp ? { v: VERSION, id, ok: true, data: { markdown: help } }
  : !request ? { v: VERSION, id, ok: false, error: { code: 'INVALID_REQUEST', message } }
  : fileError ? failure(id, fileError)
  : request.action === 'doctor' ? await doctor(request, send)
  : tabs ? await queryTabs(request, tabs)
  : wait ? await openAndWait(request)
  : await send(request);
if (request && !response.ok) await explainRejection(request, response);
if (response.ok && request?.action === 'screenshot') {
  try { response = saveScreenshot(response, output, request.params.format); }
  catch { response = failure(id, 'SCREENSHOT_FILE_ERROR'); }
}

if (json) console.log(JSON.stringify(response));
else if (request?.action === 'doctor') console.log(doctorMarkdown(response));
else if (tabs) console.log(response.data.results.map(item => batchMarkdown(item, request.params)).join('\n\n'));
else if (wait && response.ok) console.log(`${openedTab(response.data.tab, request.params)} · ${markdown(response.data, request.params)}`);
else if (response.error?.tab !== undefined) console.error(`${response.error.code}: ${openedTab(response.error.tab, request.params)} 已创建，等待失败。${response.error.message}`);
else if (response.ok) console.log(markdown(response.data, request?.params ?? {}, request?.action));
else console.error(`${response.error.code}: ${response.error.message}`);
process.exitCode = response.ok ? 0 : (!request || fileError === 'SCRIPT_FILE_ERROR' ? 2 : 1);
