// Shared by the MV3 worker, Native Host and CLI. Keep this module browser-safe.
export const VERSION = 1;
export const MAX_BYTES = 900 * 1024;
export const actions = ['status', 'tabs'];

const messages = {
  INVALID_REQUEST: '请求格式不正确。用法：ycu status|tabs [--json]',
  INVALID_RESPONSE: '浏览器返回了无效响应。',
  NOT_CONNECTED: '未连接到扩展，请检查 Chrome、扩展和 Native Host 注册。',
  PERMISSION_DENIED: '请在扩展的站点访问设置中允许所有网站。',
  TOO_LARGE: '消息超过 900 KiB。',
  TIMEOUT: '请求超时。',
  BUSY: '请求过多，请稍后再试。',
  BROWSER_ERROR: '无法读取浏览器状态。',
};

export function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function failure(id, code) {
  return { v: VERSION, id: validId(id) ? id : null, ok: false, error: { code, message: messages[code] } };
}

function fields(value, ...names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k));
}

export function validRequest(req) {
  return fields(req, 'v', 'id', 'action', 'params', 'timeoutMs')
    && req.v === VERSION && validId(req.id) && actions.includes(req.action)
    && fields(req.params) && Number.isInteger(req.timeoutMs) && req.timeoutMs > 0 && req.timeoutMs <= 60000;
}

export function publicUrl(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)
    || url.hostname === 'chromewebstore.google.com'
    || (url.hostname === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname))) return null;
  return url.origin + url.pathname;
}

function validTab(tab) {
  return fields(tab, 'tab', 'title', 'url', 'active')
    && Number.isSafeInteger(tab.tab) && tab.tab >= 0 && typeof tab.title === 'string'
    && typeof tab.url === 'string' && publicUrl(tab.url) === tab.url && typeof tab.active === 'boolean';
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
  if (req.action === 'status') {
    return fields(data, 'extensionVersion', 'siteAccess') && typeof data.extensionVersion === 'string'
      && /^\d+(?:\.\d+){0,3}$/.test(data.extensionVersion) && typeof data.siteAccess === 'boolean';
  }
  return req.action === 'tabs' && fields(data, 'tabs') && Array.isArray(data.tabs) && data.tabs.every(validTab);
}
