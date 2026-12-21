(() => {
  if (typeof globalThis.ycu === 'function') return;
  const { normalize, visible, text, describe, extract } = globalThis.ycuSemantic;
  let refs = new Map();
  // A restored history entry can have the very same Element objects.
  for (const event of ['pagehide', 'popstate', 'hashchange']) {
    addEventListener(event, () => refs.clear(), true);
  }

  function identity(node, info) {
    return JSON.stringify([location.href, info, node.id, node.getAttribute('name'), node.type,
      node.href, node.form?.action, node.formAction, node.getAttribute('data-id'),
      node.getAttribute('target'), node.getAttribute('formtarget'), node.getAttribute('formmethod'),
      node.matches('button') ? node.value : null]);
  }

  function context(node) {
    return node.parentElement.closest('tr,li,article,section,form,[role=row],[data-id]') ?? node.parentElement;
  }

  function snapshot(interactive, deadline) {
    const snapshotId = 's' + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(36)).join('');
    const next = new Map();
    const contexts = new Map();
    function register(node, info) {
      const ref = `@${snapshotId}:e${next.size + 1}`;
      const scope = context(node);
      if (!contexts.has(scope)) contexts.set(scope, normalize(text(scope)));
      next.set(ref, { node, parent: node.parentElement, scope, label: contexts.get(scope), key: identity(node, info) });
      return ref;
    }
    const result = extract(document.body, register, interactive);
    if (Date.now() >= deadline) return { error: 'TIMEOUT' };
    refs = next;
    return { data: { snapshotId, ...result } };
  }

  async function perform(action, params, deadline) {
    const saved = refs.get(params.ref);
    if (!saved || !visible(saved.node)) return { error: 'STALE_REF' };
    const { node, scope } = saved;
    const info = describe(node);
    if (!info || identity(node, info) !== saved.key || node.parentElement !== saved.parent
      || context(node) !== scope || normalize(text(scope)) !== saved.label) return { error: 'STALE_REF' };
    if (!info.actions.includes(action)) return { error: 'UNSUPPORTED_ACTION' };
    if (Date.now() >= deadline) return { error: 'TIMEOUT' };
    if (action === 'click') {
      node.click();
      return { data: { dispatched: true } };
    }
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, params.text);
    node.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText' }));
    // Give controlled components a turn to reject or replace the value.
    await new Promise(resolve => setTimeout(resolve, 60));
    if (!node.isConnected || node.ownerDocument !== document || node.value !== params.text) {
      return { error: 'VALUE_MISMATCH' };
    }
    return { data: { matched: true } };
  }

  globalThis.ycu = (action, params, url, deadline) => {
    if (Date.now() >= deadline) return { error: 'TIMEOUT' };
    if (location.href !== url) return { error: 'STALE_REF' };
    switch (action) {
      case 'snapshot': return snapshot(params.interactive, deadline);
      case 'read': {
        const main = [...document.querySelectorAll('main,[role=main]')].find(visible);
        return { data: extract(main ?? document.body) };
      }
      case 'wait': {
        const body = document.body;
        const content = body && normalize(text(body));
        const satisfied = params.ready ? document.readyState !== 'loading' && !!content
          : !!content?.includes(normalize(params.text));
        return { data: { satisfied } };
      }
      case 'click': case 'fill': return perform(action, params, deadline);
      default: return { error: 'INVALID_REQUEST' };
    }
  };
})();
