import { failure, MAX_BYTES, publicUrl, validRequest, VERSION } from './protocol.js';

function describe(tab) {
  if (tab.incognito || !Number.isSafeInteger(tab.id) || tab.id < 0) return null;
  const url = publicUrl(tab.url);
  if (!url) return null;
  return { tab: tab.id, title: tab.title ?? '', url, active: tab.active };
}

export async function handle(req, api = chrome) {
  if (!validRequest(req)) return failure(req?.id, 'INVALID_REQUEST');
  const { id } = req;
  try {
    const manifest = api.runtime.getManifest();
    const siteAccess = await api.permissions.contains({ origins: manifest.host_permissions });
    let data;
    if (req.action === 'status') {
      data = { extensionVersion: manifest.version, siteAccess };
    } else if (req.action === 'tabs') {
      if (!siteAccess) return failure(id, 'PERMISSION_DENIED');
      const tabs = await api.tabs.query({});
      data = { tabs: tabs.map(describe).filter(Boolean) };
    }
    const res = { v: VERSION, id, ok: true, data };
    return new TextEncoder().encode(JSON.stringify(res)).length > MAX_BYTES
      ? failure(id, 'TOO_LARGE') : res;
  } catch {
    return failure(id, 'BROWSER_ERROR');
  }
}
