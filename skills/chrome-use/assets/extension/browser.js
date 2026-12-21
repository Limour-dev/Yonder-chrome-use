import { deadlineFor, failure, lostReply, MAX_BYTES, publicUrl, validRequest, validResult, VERSION, waitCondition } from './protocol.js';
import { screenshot } from './screenshot.js';

const queues = new Map();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const pollDelays = [100, 150, 250, 500];

function describe(tab) {
  if (tab.incognito || !Number.isSafeInteger(tab.id) || tab.id < 0) return null;
  const url = publicUrl(tab.url);
  if (!url) return null;
  return { tab: tab.id, title: tab.title ?? '', url, active: tab.active };
}

function success(id, data) {
  const res = { v: VERSION, id, ok: true, data };
  return new TextEncoder().encode(JSON.stringify(res)).length > MAX_BYTES
    ? failure(id, 'TOO_LARGE') : res;
}

// Serialized into the page's MAIN world, never evaluated by the worker or Host.
async function runInPage(url, deadline, limit, script) {
  if (location.href !== url) return { error: 'BROWSER_ERROR' };
  if (Date.now() >= deadline) return { error: 'TIMEOUT' };
  let value;
  try {
    value = await script();
  } catch {
    return { error: 'SCRIPT_ERROR' };
  }
  try {
    const json = JSON.stringify(value ?? null);
    if (typeof json !== 'string') return { error: 'INVALID_RESULT' };
    return json.length > limit ? { error: 'TOO_LARGE' } : { json };
  } catch {
    return { error: 'INVALID_RESULT' };
  }
}

async function userScriptsEnabled(api) {
  try {
    if (!api.userScripts?.execute) return false;
    await api.userScripts.getScripts(); // Also checks Chrome's per-extension toggle.
    return true;
  } catch {
    return null;
  }
}

async function diagnose(api, manifest) {
  const [siteAccess, userScripts] = await Promise.all([
    Promise.resolve().then(() => api.permissions.contains({ origins: manifest.host_permissions })).catch(() => null),
    userScriptsEnabled(api),
  ]);
  // Check the loaded extension, not a potentially newer manifest on disk.
  // Never query tabs, execute scripts, capture pixels or attach a debugger here.
  return {
    extensionVersion: manifest.version, extensionId: api.runtime.id, siteAccess, userScripts,
    visibleScreenshot: manifest.host_permissions.includes('<all_urls>') && !!api.tabs?.captureVisibleTab,
    backgroundScreenshot: !!(api.debugger?.attach && api.debugger.sendCommand && api.debugger.detach),
  };
}

async function runFile(req, api, target, url, deadline) {
  if (!await userScriptsEnabled(api)) return { error: 'USER_SCRIPTS_DISABLED' };
  if (Date.now() >= deadline) return { error: 'TIMEOUT' };
  const code = `(${runInPage})(${JSON.stringify(url)}, ${deadline}, ${MAX_BYTES}, async () => {\n${req.params.code}\n})`;
  let reply;
  try {
    [reply] = await api.userScripts.execute({ target, world: 'MAIN', js: [{ code }] });
  } catch {
    return { error: 'OUTCOME_UNKNOWN' };
  }
  // The page controls its JS environment. Never forward its objects or errors as protocol envelopes.
  if (reply?.documentId !== target.documentIds[0]) return { error: 'OUTCOME_UNKNOWN' };
  // Chrome may return null for a syntax error; a user-returned null is wrapped as { json: 'null' }.
  if (reply.error || reply.result === null) return { error: 'SCRIPT_ERROR' };
  const { json, error } = reply.result ?? {};
  if (['BROWSER_ERROR', 'TIMEOUT', 'SCRIPT_ERROR', 'INVALID_RESULT', 'TOO_LARGE'].includes(error)) return { error };
  if (typeof json !== 'string') return { error: 'OUTCOME_UNKNOWN' };
  if (json.length > MAX_BYTES) return { error: 'TOO_LARGE' };
  try {
    const result = JSON.parse(json);
    if (validResult(result)) return { data: { result } };
  } catch { /* Invalid page JSON. */ }
  return { error: 'INVALID_RESULT' };
}

// Pin both installation and dispatch to the probed main document. executeScript
// also rechecks Chrome's current host permissions on each call.
async function pageCommand(req, api, current, deadline, target) {
  const { url } = current;
  if (req.params.urlPath) return { data: { satisfied: new URL(url).pathname === req.params.urlPath } };
  const stale = req.params.cursor ? 'STALE_CURSOR' : ['run', 'screenshot'].includes(req.action) ? 'BROWSER_ERROR' : 'STALE_REF';
  const execute = options => api.scripting.executeScript({ target, world: 'ISOLATED', ...options });
  const [probe] = await execute({ func: () => ({ url: location.href, installed: typeof globalThis.ycu === 'function' }) });
  if (!probe?.documentId || !probe.result) return { error: req.action === 'wait' ? 'RESTRICTED_PAGE' : stale };
  if (probe.result.url !== url) return { error: stale };
  if (Date.now() >= deadline) return { error: 'TIMEOUT' };
  if (req.action === 'screenshot') {
    return screenshot(api, current, probe.documentId, req.params.format, deadline);
  }
  target.documentIds = [probe.documentId];
  if (req.action === 'run') return runFile(req, api, target, url, deadline);
  if (!probe.result.installed) {
    if (req.params.ref || req.params.cursor) return { error: stale };
    await execute({ files: ['content/semantic.js', 'content/index.js'] });
  }
  if (Date.now() >= deadline) return { error: 'TIMEOUT' };
  try {
    const [reply] = await execute({
      func: (...args) => globalThis.ycu(...args),
      args: [req.action, req.params, url, deadline],
    });
    if (reply?.documentId === probe.documentId && reply.result) {
      return reply.result;
    }
  } catch { /* Navigation or the renderer may have interrupted dispatch. */ }
  if (req.action === 'wait') return { error: 'RESTRICTED_PAGE' };
  return { error: lostReply(req, 'BROWSER_ERROR').error.code };
}

function stabilityWindow(previous, documentId, url, revision) {
  if (!documentId || !Number.isSafeInteger(revision)) return;
  if (previous?.documentId === documentId && previous.url === url && previous.revision === revision) return previous;
  return { documentId, url, revision, since: Date.now() };
}

async function run(req, api, start, deadline) {
  const { action, id, tab, params } = req;
  const manifest = api.runtime.getManifest();
  if (action === 'doctor') return success(id, await diagnose(api, manifest));
  const needsComplete = params.gone || params.stableMs;
  let failedProbe, stable;
  let poll = 0;
  while (Date.now() < deadline) {
    const siteAccess = await api.permissions.contains({ origins: manifest.host_permissions });
    if (Date.now() >= deadline) break;
    if (action === 'status') return success(id, { extensionVersion: manifest.version, siteAccess });
    if (!siteAccess) return failure(id, 'PERMISSION_DENIED');
    if (action === 'tabs') return success(id, { tabs: (await api.tabs.query({})).map(describe).filter(Boolean) });
    if (action === 'open') {
      const created = await api.tabs.create({ url: params.url, active: params.active === true });
      return success(id, { tab: created.id });
    }
    const current = await api.tabs.get(tab).catch(() => null);
    if (!current || current.id !== tab) return failure(id, 'TAB_GONE');
    // A newly created tab can have only a pending URL. Never read the
    // previous document as the result of an in-progress navigation.
    if (current.incognito || (current.pendingUrl && !publicUrl(current.pendingUrl))) {
      return failure(id, 'RESTRICTED_PAGE');
    }
    if (current.pendingUrl || (current.status === 'loading' && (!current.url || needsComplete))) {
      stable = undefined;
      failedProbe = undefined;
      if (params.cursor) return failure(id, 'STALE_CURSOR');
      if (action !== 'wait') return failure(id, params.ref ? 'STALE_REF' : 'BROWSER_ERROR');
    } else {
      if (!publicUrl(current.url)) return failure(id, 'RESTRICTED_PAGE');
      if (Date.now() >= deadline) break;
      if (action === 'activate') {
        const selected = current.active ? current : await api.tabs.update(tab, { active: true });
        if (selected?.id !== tab || selected.active !== true) return failure(id, 'OUTCOME_UNKNOWN');
        return success(id, { tab, active: true });
      }
      if (action === 'reload') {
        await api.tabs.reload(tab);
        return success(id, { tab, requested: action });
      }
      if (action === 'close') {
        if (current.active !== false) return failure(id, 'ACTIVE_TAB');
        await api.tabs.remove(tab);
        if (Date.now() >= deadline) return failure(id, 'OUTCOME_UNKNOWN');
        // Never infer closure from a missing URL or a failed lookup.
        const remaining = await api.tabs.query({}).catch(() => null);
        if (!remaining || remaining.some(t => t.id === tab)) return failure(id, 'OUTCOME_UNKNOWN');
        return success(id, { tab, closed: true });
      }
      const target = { tabId: tab };
      const probeStart = Date.now();
      let result;
      try {
        result = await pageCommand(req, api, current, deadline, target);
        const documentId = target.documentIds?.[0];
        if (params.stableMs && result.data) {
          stable = stabilityWindow(stable, documentId, current.url, result.data.revision);
          // Do not count time spent awaiting a slow final probe as stable time.
          result = { data: { satisfied: !!stable && probeStart - stable.since >= params.stableMs } };
        }
        if (needsComplete && result.data?.satisfied && Date.now() < deadline) {
          // Even an identical URL can now belong to a different main document.
          const [latest] = await api.scripting.executeScript({
            target: { tabId: tab }, world: 'ISOLATED', func: () => location.href,
          });
          if (latest?.documentId !== documentId || latest.result !== current.url) result = { error: 'STALE_REF' };
        }
      } catch {
        result = { error: 'RESTRICTED_PAGE' };
      }
      if (action !== 'wait') {
        return result.error ? failure(id, result.error) : success(id, { tab, ...result.data });
      }
      if (result.error) stable = undefined;
      // Chrome can reject injection both on access denial and when the main
      // document vanishes. Recheck permissions and the original tab on the
      // next pass; a second failure on the same stable target is not a redirect.
      if (result.error === 'RESTRICTED_PAGE') {
        const documentId = target.documentIds?.[0];
        if (current.status !== 'loading' && failedProbe?.url === current.url && failedProbe.documentId === documentId) {
          return failure(id, 'RESTRICTED_PAGE');
        }
        const firstFailure = !failedProbe;
        failedProbe = { url: current.url, documentId };
        if (firstFailure) continue; // Recheck revocation or a vanished tab even on a short wait.
      } else {
        failedProbe = undefined;
        if (result.error && result.error !== 'STALE_REF') return failure(id, result.error);
      }
      if (result.data?.satisfied === true && Date.now() < deadline) {
        if (needsComplete) {
          // A navigation may have started while examining the old document.
          const latest = await api.tabs.get(tab).catch(() => null);
          if (Date.now() >= deadline) break;
          if (!latest || latest.id !== tab) return failure(id, 'TAB_GONE');
          if (latest.pendingUrl || latest.status === 'loading' || latest.url !== current.url) {
            stable = undefined;
            continue;
          }
        }
        return success(id, { tab, condition: waitCondition(params), elapsedMs: Date.now() - start });
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const nextSample = stable ? Math.max(0, stable.since + params.stableMs - Date.now()) : Infinity;
    const delay = pollDelays[Math.min(poll++, pollDelays.length - 1)];
    await sleep(Math.min(delay, remaining, nextSample));
  }
  return failure(id, 'TIMEOUT');
}

export async function handle(req, api = chrome) {
  if (!validRequest(req)) return failure(req?.id, 'INVALID_REQUEST');
  const start = Date.now();
  const deadline = deadlineFor(req, start);
  if (deadline <= start) return failure(req.id, 'TIMEOUT');
  const previous = queues.get(req.tab) ?? Promise.resolve();
  // A short queued timeout must not let later calls overtake a longer one.
  // Bound the renderer call too: content checks this same deadline before
  // any side effect, even if a frozen document wakes up later.
  let started = false;
  let expired = false;
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      expired = true;
      resolve(started ? lostReply(req, 'TIMEOUT') : failure(req.id, 'TIMEOUT'));
    }, deadline - Date.now());
  });
  const task = previous.then(() => {
    if (expired) return timeout;
    started = true;
    return Promise.race([run(req, api, start, deadline), timeout]);
  }).catch(() => failure(req.id, 'BROWSER_ERROR'));
  if (req.tab !== undefined) queues.set(req.tab, task);
  task.then(() => {
    clearTimeout(timer);
    if (queues.get(req.tab) === task) queues.delete(req.tab);
  });
  return Promise.race([task, timeout]);
}
