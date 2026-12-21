// Shared by the MV3 worker, Native Host and CLI. Keep this module browser-safe.
export const VERSION = 1;
export const MAX_BYTES = 900 * 1024;
const writes = ['open', 'activate', 'run', 'fill', 'select', 'check', 'uncheck', 'click', 'press', 'hover', 'scroll', 'back', 'reload', 'close'];

const messages = {
  INVALID_REQUEST: '请求格式不正确。用法：ycu status|doctor|tabs|open|activate|batch|snapshot|find|screenshot|read|wait|run|fill|select|check|uncheck|click|press|hover|diff|scroll|back|reload|close [参数] [--json]',
  INVALID_RESPONSE: '浏览器返回了无效响应。',
  NOT_CONNECTED: '未连接到扩展，请检查 Chrome、扩展和 Native Host 注册。',
  PERMISSION_DENIED: '请在扩展的站点访问设置中允许所有网站。',
  TOO_LARGE: '消息超过 900 KiB。',
  DOM_LIMIT: 'DOM 遍历次数或深度超限，可用 snapshot --scope 缩小范围。',
  SCREENSHOT_DISABLED: '活动页截图需要 <all_urls> 权限，请确认 visible 配置并重新加载扩展；未启用时改用 snapshot/read/run。',
  BACKGROUND_CAPTURE_DISABLED: '目标不是窗口活动页，未配置后台截图权限；未启用时改用 snapshot/read/run 或活动页截图。',
  SCREENSHOT_FAILED: '截图失败，请检查目标页面、活动页状态和截图频率。',
  SCREENSHOT_FILE_ERROR: '无法保存截图，请指定可写目录中不存在的文件。',
  SCRIPT_FILE_ERROR: '请提供可读、非空的 UTF-8 脚本文件。',
  USER_SCRIPTS_DISABLED: '请使用 Chrome 135+，并在扩展详情中开启「允许用户脚本」（138 之前开启开发者模式）；未开启时改用 snapshot/screenshot。',
  SCRIPT_ERROR: '脚本编译或执行失败，请先核实页面状态。',
  INVALID_RESULT: '脚本结果无法以 JSON 返回，请先核实页面状态。',
  TIMEOUT: '请求超时，可结合 snapshot、screenshot 和 run 继续核实或处理页面验证。',
  BUSY: '请求过多，请稍后再试。',
  BROWSER_ERROR: '浏览器操作失败。',
  TAB_GONE: '目标标签页不存在。',
  ACTIVE_TAB: '不关闭所在窗口的活动标签页。',
  RESTRICTED_PAGE: '无法访问目标页面。',
  STALE_REF: '页面或元素已变化，请重新获取快照。',
  INVALID_SCOPE: '范围必须唯一匹配主文档正文中的可见元素。',
  STALE_CURSOR: '续读位置已失效，请核对标签页后用 read --limit 重新读取。',
  NO_BACK_ENTRY: '没有可确认的同源上一页。',
  UNSUPPORTED_ACTION: '目标元素不支持此操作，可改用 run 页面脚本或 screenshot 核实。',
  VALUE_MISMATCH: '输入后回读不匹配。',
  OUTCOME_UNKNOWN: '操作结果未知，请先核实页面状态，不要重复执行。',
};

export function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function failure(id, code) {
  return { v: VERSION, id: validId(id) ? id : null, ok: false, error: { code, message: messages[code] } };
}

// Once a write has left this process, losing its reply is not proof of failure.
export function lostReply(req, code) {
  return failure(req.id, writes.includes(req.action) ? 'OUTCOME_UNKNOWN' : code);
}

function fields(value, ...names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k));
}

export function publicUrl(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, '');
  if (!['http:', 'https:'].includes(url.protocol)
    || host === 'chromewebstore.google.com'
    || (host === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname))) return null;
  return url.origin + url.pathname;
}

function validUrl(raw) {
  if (!publicUrl(raw) || !/^https?:\/\//i.test(raw) || /[\s\x00-\x1f\x7f\\]/.test(raw)) return false;
  const url = new URL(raw);
  return !url.username && !url.password;
}

function validPath(path) {
  // Match the serialized pathname shown by tabs, not a URL or a relative reference.
  return typeof path === 'string' && /^\/(?!\/)/.test(path)
    && new URL('https://example.org' + path).pathname === path;
}

const tabId = id => Number.isInteger(id) && id >= 0 && id <= 2147483647;
const ref = value => typeof value === 'string' && /^@s[a-z0-9]{1,64}:e[1-9]\d{0,8}$/.test(value);
const cursor = value => typeof value === 'string' && /^c[0-9a-f]{32}$/.test(value);

const nonblank = value => typeof value === 'string' && !!value.trim();
const roles = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'textbox', 'combobox', 'input'];

function controlQuery(p) {
  const keys = ['role', 'name', 'exact'].filter(k => Object.hasOwn(p ?? {}, k));
  return fields(p, ...keys) && (keys.includes('role') || keys.includes('name'))
    && (!keys.includes('role') || roles.includes(p.role))
    && (!keys.includes('name') || nonblank(p.name))
    && (!keys.includes('exact') || (keys.includes('name') && p.exact === true));
}

export function waitCondition(p) {
  if (p.urlPath) return 'urlPath';
  if (p.stableMs) return 'stable';
  return p.ready ? 'ready' : p.gone ? 'gone' : p.text ? 'text' : 'control';
}

export function validRequest(req) {
  const page = !['status', 'doctor', 'tabs', 'open'].includes(req?.action);
  const timed = Object.hasOwn(req ?? {}, 'deadlineMs');
  if (!fields(req, 'v', 'id', 'action', 'params', 'timeoutMs', ...(timed ? ['deadlineMs'] : []), ...(page ? ['tab'] : []))
    || (timed && (!Number.isSafeInteger(req.deadlineMs) || req.deadlineMs <= 0))
    || req.v !== VERSION || !validId(req.id) || (page && !tabId(req.tab))
    || !Number.isInteger(req.timeoutMs) || req.timeoutMs <= 0 || req.timeoutMs > 60000) return false;
  const p = req.params;
  switch (req.action) {
    case 'read': {
      if (fields(p, 'cursor')) return cursor(p.cursor);
      const options = p?.frames === true ? ['frames'] : [];
      return fields(p, ...options) || (fields(p, ...options, 'limit')
        && Number.isInteger(p.limit) && p.limit >= 2 && p.limit <= 120000);
    }
    case 'status': case 'doctor': case 'tabs': case 'diff':
    case 'activate': case 'back': case 'reload': case 'close': return fields(p);
    case 'scroll': return (fields(p, 'direction') && ['up', 'down'].includes(p.direction))
      || (fields(p, 'ref') && ref(p.ref));
    case 'open': return (fields(p, 'url') || (fields(p, 'url', 'active') && p.active === true)) && validUrl(p.url);
    case 'run': return fields(p, 'code') && typeof p.code === 'string' && !!p.code.trim();
    case 'screenshot': return fields(p, 'format') && ['png', 'jpeg'].includes(p.format);
    case 'snapshot': return (fields(p, 'interactive') || (fields(p, 'interactive', 'scope')
      && typeof p.scope === 'string' && /^(?:[.#][a-zA-Z_][\w-]{0,127}|main|article|section|nav|aside|form|dialog)$/.test(p.scope)))
      && typeof p.interactive === 'boolean';
    case 'find': return controlQuery(p) || (nonblank(p?.text) && (fields(p, 'text')
      || (fields(p, 'text', 'context') && Number.isInteger(p.context) && p.context >= 0 && p.context <= 50)));
    case 'wait': return controlQuery(p) || (fields(p, 'ready') && p.ready === true)
      || (fields(p, 'urlPath') && validPath(p.urlPath))
      || (fields(p, 'stableMs') && Number.isInteger(p.stableMs) && p.stableMs > 0 && p.stableMs <= 60000)
      || (nonblank(p?.text) && (fields(p, 'text') || (fields(p, 'text', 'gone') && p.gone === true)));
    case 'fill': return fields(p, 'ref', 'text') && ref(p.ref) && typeof p.text === 'string';
    case 'select': return fields(p, 'ref', 'option') && ref(p.ref)
      && typeof p.option === 'string' && /^o[1-9]\d{0,2}$/.test(p.option);
    case 'press': return fields(p, 'ref', 'key') && ref(p.ref)
      && ['Enter', 'Escape', 'ArrowUp', 'ArrowDown'].includes(p.key);
    case 'hover':
    case 'check': case 'uncheck':
    case 'click': return fields(p, 'ref') && ref(p.ref);
    default: return false;
  }
}

// Legacy v1 senders supply only a duration. A remote deadline can shorten,
// but never extend, the local maximum measured from receipt.
export function deadlineFor(req, start) {
  return Math.min(req.deadlineMs ?? Infinity, start + req.timeoutMs);
}

function validTab(tab) {
  return fields(tab, 'tab', 'title', 'url', 'active')
    && tabId(tab.tab) && typeof tab.title === 'string'
    && typeof tab.url === 'string' && publicUrl(tab.url) === tab.url && typeof tab.active === 'boolean';
}

// Keep user results within the native messaging JSON parser's nesting limit.
export function validResult(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  return depth < 64 && (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)
    && Object.values(value).every(item => validResult(item, depth + 1));
}

// CDP returns base64 without a data URL prefix. Reject malformed or mismatched
// envelopes before the CLI decodes anything to a local file.
export function validImage(image, format) {
  if (typeof image !== 'string' || !image.length || image.length > MAX_BYTES
    || image.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) return false;
  const bytes = atob(image);
  return format === 'png'
    ? bytes.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR') && bytes.endsWith('IEND\xaeB`\x82')
    : format === 'jpeg' && bytes.startsWith('\xff\xd8\xff') && bytes.endsWith('\xff\xd9');
}

// Error codes are protocol data. Render the receiving version's own copy.
export function localResponse(res, req) {
  if (!validResponse(res, req)) return lostReply(req, 'INVALID_RESPONSE');
  return res.ok ? res : failure(req.id, res.error.code);
}

export function validResponse(res, req) {
  if (res?.v !== VERSION || res.id !== req.id) return false;
  if (res.ok === false) {
    return fields(res, 'v', 'id', 'ok', 'error') && fields(res.error, 'code', 'message')
      && typeof res.error.code === 'string' && Object.hasOwn(messages, res.error.code)
      && typeof res.error.message === 'string';
  }
  if (res.ok !== true || !fields(res, 'v', 'id', 'ok', 'data')) return false;
  const { data } = res;
  if (req.tab !== undefined && data?.tab !== req.tab) return false;
  switch (req.action) {
    case 'status': case 'doctor': {
      const doctor = req.action === 'doctor';
      const probes = doctor ? ['siteAccess', 'userScripts', 'visibleScreenshot', 'backgroundScreenshot'] : ['siteAccess'];
      return fields(data, 'extensionVersion', ...probes, ...(doctor ? ['extensionId'] : []))
        && typeof data.extensionVersion === 'string' && /^\d+(?:\.\d+){0,3}$/.test(data.extensionVersion)
        && (!doctor || (typeof data.extensionId === 'string' && /^[a-p]{32}$/.test(data.extensionId)))
        && probes.every(key => typeof data[key] === 'boolean' || (doctor && data[key] === null));
    }
    case 'tabs': return fields(data, 'tabs') && Array.isArray(data.tabs) && data.tabs.every(validTab);
    case 'open': return fields(data, 'tab') && tabId(data.tab);
    case 'activate': return fields(data, 'tab', 'active') && data.active === true;
    case 'run': return fields(data, 'tab', 'result') && validResult(data.result);
    case 'screenshot': return fields(data, 'tab', 'image') && validImage(data.image, req.params.format);
    case 'back': case 'reload': return fields(data, 'tab', 'requested') && data.requested === req.action;
    case 'close': return fields(data, 'tab', 'closed') && data.closed === true;
    case 'scroll': return req.params.ref
      ? fields(data, 'tab', 'left', 'top') && Number.isFinite(data.left) && Number.isFinite(data.top)
      : fields(data, 'tab', 'before', 'after', 'atBoundary')
        && Number.isFinite(data.before) && Number.isFinite(data.after) && typeof data.atBoundary === 'boolean';
    case 'find': case 'diff': case 'snapshot': {
      if (typeof data.markdown !== 'string' || data.markdown.length > 120000 || typeof data.truncated !== 'boolean') return false;
      if (req.action === 'find' && req.params.text) return fields(data, 'tab', 'markdown', 'truncated');
      return fields(data, 'tab', 'snapshotId', 'markdown', 'truncated', ...(req.action === 'diff' ? ['reset'] : []))
        && (req.action !== 'diff' || typeof data.reset === 'boolean')
        && typeof data.snapshotId === 'string' && /^s[a-z0-9]{1,64}$/.test(data.snapshotId);
    }
    case 'read': {
      const { limit, cursor: previous } = req.params;
      const paged = limit !== undefined || previous !== undefined;
      if (!fields(data, 'tab', 'markdown', 'truncated', ...(paged ? ['nextCursor'] : []))
        || typeof data.markdown !== 'string' || typeof data.truncated !== 'boolean') return false;
      if (!paged) return data.markdown.length <= 120000;
      return data.markdown.length <= (limit ?? 120000)
        && (data.markdown.length > 0 || (!previous && !data.truncated))
        && (data.nextCursor === null || (data.truncated && cursor(data.nextCursor) && data.nextCursor !== previous));
    }
    case 'wait': return fields(data, 'tab', 'condition', 'elapsedMs')
      && data.condition === waitCondition(req.params)
      && Number.isInteger(data.elapsedMs) && data.elapsedMs >= (req.params.stableMs ?? 0) && data.elapsedMs <= req.timeoutMs;
    case 'fill': case 'select': return fields(data, 'tab', 'matched') && data.matched === true;
    case 'check': case 'uncheck': return fields(data, 'tab', 'checked') && data.checked === (req.action === 'check');
    case 'press': case 'hover':
    case 'click': return fields(data, 'tab', 'dispatched') && data.dispatched === true;
    default: return false;
  }
}
