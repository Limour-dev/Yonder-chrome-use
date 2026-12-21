import { MAX_BYTES, validImage } from './protocol.js';

const failed = { error: 'SCREENSHOT_FAILED' };
const timeout = { error: 'TIMEOUT' };
// A timed-out attach/detach may still be pending after the tab queue advances.
const sessions = new Set();

async function bounded(deadline, capture) {
  if (Date.now() >= deadline) return timeout;
  let timer;
  try {
    const expired = new Promise(resolve => { timer = setTimeout(resolve, deadline - Date.now(), timeout); });
    return await Promise.race([capture(), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export async function screenshot(api, current, documentId, format, deadline) {
  const { id: tabId, url, active, windowId } = current;
  const target = { tabId };
  const options = format === 'jpeg' ? { format, quality: 80 } : { format };
  const matches = tab => tab.id === tabId && !tab.incognito && !tab.pendingUrl && tab.url === url
    && tab.active === active && tab.windowId === windowId;
  let changed = false;

  async function sameDocument() {
    // Check the current main frame, not a document retained in the back/forward cache.
    const [probe] = await api.scripting.executeScript({ target, world: 'ISOLATED', func: () => location.href });
    if (probe?.documentId !== documentId || probe.result !== url) return false;
    const tab = await api.tabs.get(tabId);
    return !changed && matches(tab);
  }

  async function capture() {
    if (!await sameDocument()) return failed;
    if (Date.now() >= deadline) return timeout;
    let image;
    if (active) {
      const dataUrl = await api.tabs.captureVisibleTab(windowId, options);
      const prefix = `data:image/${format};base64,`;
      if (!dataUrl.startsWith(prefix)) return failed;
      image = dataUrl.slice(prefix.length);
    } else {
      const result = await api.debugger.sendCommand(target, 'Page.captureScreenshot', {
        ...options, fromSurface: true, captureBeyondViewport: false,
      });
      image = result.data;
    }
    if (Date.now() >= deadline) return timeout;
    if (!await sameDocument()) return failed;
    if (image?.length > MAX_BYTES) return { error: 'TOO_LARGE' };
    return validImage(image, format) ? { data: { image } } : failed;
  }

  try {
    const tab = await api.tabs.get(tabId);
    if (!matches(tab) || typeof tab.active !== 'boolean') return failed;
    if (Date.now() >= deadline) return timeout;
    if (active) {
      // captureVisibleTab takes a window, not a tab. Reject switch-away-and-back
      // races as well as a changed final selection. Never escalate on failure.
      if (!Number.isInteger(windowId) || windowId < 0) return failed;
      if (!api.runtime.getManifest().host_permissions.includes('<all_urls>')) return { error: 'SCREENSHOT_DISABLED' };
      const onActivated = info => { if (info.windowId === windowId) changed = true; };
      const onDetached = id => { if (id === tabId) changed = true; };
      try {
        api.tabs.onActivated.addListener(onActivated);
        api.tabs.onDetached.addListener(onDetached);
        return await bounded(deadline, capture);
      } finally {
        api.tabs.onActivated.removeListener(onActivated);
        api.tabs.onDetached.removeListener(onDetached);
      }
    }

    if (!api.debugger?.attach) return { error: 'BACKGROUND_CAPTURE_DISABLED' };
    if (sessions.has(tabId)) return { error: 'BUSY' };
    sessions.add(tabId);
    try {
      await api.debugger.attach(target, '1.3');
      try {
        return await bounded(deadline, capture);
      } finally {
        await api.debugger.detach(target);
      }
    } finally {
      sessions.delete(tabId);
    }
  } catch {
    return failed;
  }
}
