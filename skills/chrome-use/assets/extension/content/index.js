(() => {
  if (typeof globalThis.ycu === 'function') return;
  const { observe, TraversalError, normalize, hasVisibleControl, isInputButton, describe, extract, readingRoot, readChunk, diff } = globalThis.ycuSemantic;
  let refs = new Map();
  let baseline;
  // Same-document navigations can reuse the URL and the very same nodes.
  function invalidate() {
    refs.clear();
    baseline = undefined;
    clearReading();
    clearSample();
  }
  for (const event of ['pagehide', 'popstate', 'hashchange']) addEventListener(event, invalidate, true);
  globalThis.navigation?.addEventListener('currententrychange', invalidate);

  function identity(node, { kind, name, flags, actions }) {
    return JSON.stringify([location.href, kind, name, flags, actions, node.id, node.getAttribute('name'), node.type,
      node.href, node.form?.action, node.formAction, node.getAttribute('data-id'),
      node.getAttribute('target'), node.getAttribute('formtarget'), node.getAttribute('formmethod'),
      isInputButton(node) || node.matches('button,input:is([type=checkbox],[type=radio])') ? node.value : null]);
  }

  function context(node) {
    return node.parentElement.closest('tr,li,article,section,form,[role=row],[data-id]') ?? node.parentElement;
  }

  function resolveScope(dom, selector) {
    const matches = document.querySelectorAll(selector);
    dom.check();
    if (matches.length !== 1) return;
    const root = matches[0];
    if (document.body?.contains(root) && dom.visible(root)
      && !root.parentElement?.closest('select,textarea,iframe,canvas')) return root;
  }

  function snapshot(dom, { interactive, scope: selector, controls, incremental }) {
    const root = selector ? resolveScope(dom, selector) : document.body;
    if (selector && !root) return { error: 'INVALID_SCOPE' };
    const snapshotId = 's' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join('');
    const next = new Map();
    const contexts = new WeakMap();
    function register(node, info) {
      const ref = `@${snapshotId}:e${next.size + 1}`;
      const scope = context(node);
      if (!contexts.has(scope)) contexts.set(scope, normalize(dom.text(scope)));
      next.set(ref, { node, selector, root, form: node.form, parent: node.parentElement, scope, label: contexts.get(scope),
        key: identity(node, info), choices: info.choices });
      return ref;
    }
    const result = extract(dom, root, { register, interactive, controls });
    const comparable = !selector && !interactive && !result.truncated;
    const patch = incremental && comparable && baseline?.url === location.href
      ? diff(baseline.markdown, result.markdown) : null;
    // A snapshot ID is public. Do not accept guessed indices for controls
    // omitted from a patch or cut off by the output limit.
    if (patch !== null || result.truncated) {
      const shown = new Set();
      const pattern = patch !== null ? /^\+ (@\S+) /gm : /^(@\S+) /gm;
      for (const match of (patch ?? result.markdown).matchAll(pattern)) shown.add(match[1]);
      for (const key of next.keys()) if (!shown.has(key)) next.delete(key);
    }
    dom.check();
    refs = next;
    baseline = comparable ? { url: location.href, markdown: result.markdown } : undefined;
    const data = { snapshotId, ...result };
    if (incremental) {
      data.reset = patch === null;
      data.markdown = patch ?? result.markdown;
    }
    return { data };
  }

  // Freeze one bounded reading per document. Keep the last continuation
  // replayable so a lost reply cannot silently skip a page.
  const idleMs = 5 * 60_000;
  let reading;
  function clearReading() {
    clearTimeout(reading?.timer);
    reading = undefined;
  }

  function read(dom, { limit, cursor, frames }) {
    let state;
    if (cursor) {
      if (reading && (reading.url !== location.href || Date.now() >= reading.expires)) clearReading();
      if (reading?.previous === cursor) return { data: reading.last };
      if (reading?.next !== cursor) return { error: 'STALE_CURSOR' };
      state = reading;
    } else {
      const result = extract(dom, readingRoot(dom, document), { paged: !!limit, frames });
      if (!limit) return { data: result };
      state = { ...result, url: location.href, limit, offset: 0 };
    }
    const markdown = readChunk(state.markdown, state.offset, state.limit);
    const offset = state.offset + markdown.length;
    const more = offset < state.markdown.length;
    const nextCursor = more ? 'c' + Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('') : null;
    const data = { markdown, truncated: more || state.truncated, nextCursor };
    dom.check();
    clearReading();
    if (more || cursor) {
      reading = { ...state, offset, previous: cursor, next: nextCursor, last: data,
        expires: Date.now() + idleMs, timer: setTimeout(clearReading, idleMs) };
    }
    return { data };
  }

  // Compare the full normalized text locally, not a truncated read or a snapshot
  // with fresh reference IDs. Only a document-local revision leaves the page.
  let sample, revision = 0;
  function clearSample() {
    clearTimeout(sample?.timer);
    sample = undefined;
  }

  function sampleText(content, deadline) {
    if (sample?.content !== content) revision++;
    clearSample();
    sample = { content, timer: setTimeout(clearSample, deadline - Date.now()) };
    return { data: { revision } };
  }

  function scroll(direction) {
    const root = document.scrollingElement;
    if (!root) return { error: 'UNSUPPORTED_ACTION' };
    const down = direction === 'down';
    const before = scrollY;
    scrollBy({ top: innerHeight * (down ? 0.9 : -0.9), behavior: 'instant' });
    const after = scrollY;
    const atBoundary = down ? after + root.clientHeight >= root.scrollHeight - 1 : after <= 1;
    return { data: { before, after, atBoundary } };
  }

  function scrollToTarget(node) {
    // Nearest leaves a fully visible target in place in each scrolling ancestor.
    node.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    const { left, top } = node.getBoundingClientRect();
    return { data: { left, top } };
  }

  function hoverEvents(node) {
    const rect = node.getBoundingClientRect();
    const position = { view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const over = { ...position, bubbles: true, cancelable: true, composed: true };
    const pointer = { pointerId: 1, pointerType: 'mouse', isPrimary: true };
    return [
      new PointerEvent('pointerover', { ...over, ...pointer }),
      new PointerEvent('pointerenter', { ...position, ...pointer }),
      new MouseEvent('mouseover', over),
      new MouseEvent('mouseenter', position),
      new PointerEvent('pointermove', { ...over, ...pointer }),
      new MouseEvent('mousemove', over),
    ];
  }

  function dispatchEvents(saved, { ref, key }, deadline) {
    const { node, parent } = saved;
    const events = key ? ['keydown', 'keyup'].map(type => new KeyboardEvent(type,
      { key, code: key, view: window, bubbles: true, cancelable: true, composed: true })) : hoverEvents(node);
    for (const [i, event] of events.entries()) {
      // A synchronous listener can navigate or replace the target. Never re-target
      // the rest of a sequence, even if the replacement looks identical.
      if (i) {
        try {
          if (refs.get(ref) !== saved || node.parentElement !== parent || !observe(deadline).visible(node)) {
            return { error: 'OUTCOME_UNKNOWN' };
          }
        } catch { return { error: 'OUTCOME_UNKNOWN' }; }
      }
      if (Date.now() >= deadline) return { error: i ? 'OUTCOME_UNKNOWN' : 'TIMEOUT' };
      node.dispatchEvent(event);
    }
    return { data: { dispatched: true } };
  }

  async function selectOption(node, { option, value }) {
    const matches = () => node.isConnected && node.ownerDocument === document && !node.multiple
      && node.options[node.selectedIndex] === option && option.value === value;
    if (!option.selected) {
      node.selectedIndex = option.index;
      node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      if (!matches()) return { error: 'VALUE_MISMATCH' };
      node.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    return matches() ? { data: { matched: true } } : { error: 'VALUE_MISMATCH' };
  }

  async function setChecked(node, checked) {
    if (node.checked !== checked) {
      const { type, name, form, value } = node;
      // Use one native activation so cancellation and radio groups work normally.
      node.click();
      await new Promise(resolve => setTimeout(resolve, 60));
      if (!node.isConnected || node.ownerDocument !== document || node.type !== type
        || node.name !== name || node.form !== form || node.value !== value
        || node.checked !== checked || (type === 'checkbox' && node.indeterminate)) {
        return { error: 'VALUE_MISMATCH' };
      }
    }
    return { data: { checked } };
  }

  function perform(dom, action, params, deadline) {
    const saved = refs.get(params.ref);
    if (!saved || !dom.visible(saved.node)) return { error: 'STALE_REF' };
    const { node, scope } = saved;
    if (saved.selector && (resolveScope(dom, saved.selector) !== saved.root || !saved.root.contains(node))) {
      return { error: 'STALE_REF' };
    }
    const info = describe(dom, node);
    if (!info || identity(node, info) !== saved.key || node.parentElement !== saved.parent
      || node.form !== saved.form || context(node) !== scope || normalize(dom.text(scope)) !== saved.label) return { error: 'STALE_REF' };
    if (Date.now() >= deadline) return { error: 'TIMEOUT' };
    if (action === 'scroll') return scrollToTarget(node);
    if (!info.actions.includes(action)) return { error: 'UNSUPPORTED_ACTION' };
    if (action === 'press' || action === 'hover') return dispatchEvents(saved, params, deadline);
    if (action === 'check' || action === 'uncheck') return setChecked(node, action === 'check');
    if (action === 'select') {
      const choice = saved.choices.get(params.option);
      if (!choice) return { error: 'UNSUPPORTED_ACTION' };
      const current = info.choices.get(params.option);
      // Even identical labels and values must not retarget a replaced option.
      if (current?.option !== choice.option || current.value !== choice.value) return { error: 'STALE_REF' };
      return selectOption(node, choice);
    }
    if (action === 'click') {
      node.click();
      return { data: { dispatched: true } };
    }
    return fill(node, params.text);
  }

  async function fill(node, text) {
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, text);
    node.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText' }));
    // Give controlled components a turn to reject or replace the value.
    await new Promise(resolve => setTimeout(resolve, 60));
    if (!node.isConnected || node.ownerDocument !== document || node.value !== text) {
      return { error: 'VALUE_MISMATCH' };
    }
    return { data: { matched: true } };
  }

  globalThis.ycu = (action, params, url, deadline) => {
    if (Date.now() >= deadline) return { error: 'TIMEOUT' };
    if (location.href !== url) return { error: params.cursor ? 'STALE_CURSOR' : 'STALE_REF' };
    try {
      return dispatch(observe(deadline), action, params, deadline);
    } catch (error) {
      if (error instanceof TraversalError) return { error: error.message };
      throw error;
    }
  };

  function dispatch(dom, action, params, deadline) {
    switch (action) {
      case 'snapshot': return snapshot(dom, params);
      case 'diff': return snapshot(dom, { incremental: true });
      case 'find': return params.text
        ? { data: extract(dom, readingRoot(dom, document), { findText: params }) }
        : snapshot(dom, { interactive: true, controls: params });
      case 'scroll': return params.ref ? perform(dom, action, params, deadline) : scroll(params.direction);
      case 'back': {
        // The browser Back button may skip entries created without a user
        // gesture. Traverse exactly one step, only to a known same-origin URL.
        const entry = globalThis.navigation?.currentEntry;
        const previous = entry && navigation.entries()[entry.index - 1];
        if (!previous?.url || !/^https?:\/\//i.test(previous.url)
          || new URL(previous.url).origin !== location.origin) return { error: 'NO_BACK_ENTRY' };
        history.back();
        return { data: { requested: 'back' } };
      }
      case 'read': return read(dom, params);
      case 'wait': {
        const body = document.body;
        if (!body || (params.ready && document.readyState === 'loading')
          || ((params.gone || params.stableMs) && document.readyState !== 'complete')) return { data: { satisfied: false } };
        if (params.role || params.name) return { data: extract(dom, body, { interactive: true, controls: params }) };
        const content = normalize(dom.text(body));
        dom.check();
        if (params.stableMs) return sampleText(content, deadline);
        const present = params.ready ? !!content || hasVisibleControl(dom, body) : content.includes(normalize(params.text));
        dom.check();
        return { data: { satisfied: params.gone ? !present : present } };
      }
      case 'press': case 'hover':
      case 'check': case 'uncheck':
      case 'click': case 'fill': case 'select': return perform(dom, action, params, deadline);
      default: return { error: 'INVALID_REQUEST' };
    }
  }
})();
