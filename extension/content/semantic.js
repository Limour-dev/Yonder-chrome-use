// Loaded only into the extension's isolated world, never the page's window.
(() => {
  const skip = 'script,style,noscript,template,[hidden],[aria-hidden="true" i],input[type=hidden]';
  const fields = 'input,textarea,select';
  const normalize = text => (text ?? '').replace(/\s+/g, ' ').trim();
  const escape = text => text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[\\`*_{}[\]<>#|@]/g, '\\$&');

  function hidden(el) {
    if (el.matches(skip) || (el.parentElement?.matches('details:not([open])')
      && !el.matches('summary:first-of-type'))) return true;
    const style = getComputedStyle(el);
    return style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0'
      || style.contentVisibility === 'hidden';
  }

  function visible(el) {
    if (!el.isConnected || el.ownerDocument !== document || !el.getClientRects().length) return false;
    for (let parent = el; parent; parent = parent.parentElement) if (hidden(parent)) return false;
    return true;
  }

  // Never use a form value, including the initial text child of a textarea,
  // as ancestor text, a label, or a wait match.
  function text(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.nodeType !== Node.ELEMENT_NODE || hidden(node) || node.matches(fields)) return '';
    if (node.localName === 'br') return '\n';
    const content = Array.from(node.childNodes, text).join('');
    return getComputedStyle(node).display.startsWith('inline') ? content : `\n${content}\n`;
  }

  function role(el) {
    const aria = el.getAttribute('role');
    if (['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'textbox', 'combobox'].includes(aria)) return aria;
    if (el.matches('a[href]')) return 'link';
    if (el.matches('button,summary,input:is([type=button],[type=reset],[type=submit],[type=image])')) return 'button';
    if (el.matches('input:is([type=checkbox],[type=radio])')) return el.type;
    if (el.matches('select')) return 'combobox';
    if (el.matches('textarea,input:is([type=text],[type=search],[type=password],[type=email],[type=url],[type=tel],:not([type]))')) return 'textbox';
    if (el.matches('input')) return 'input';
  }

  function name(el) {
    const ids = normalize(el.getAttribute('aria-labelledby')).split(' ');
    const labelled = ids.map(id => id && document.getElementById(id)).filter(Boolean);
    return normalize(labelled.map(text).join(' ')) || normalize(el.getAttribute('aria-label'))
      || normalize(Array.from(el.labels ?? [], text).join(' ')) || normalize(text(el))
      || normalize(el.getAttribute('alt')) || normalize(el.getAttribute('placeholder'))
      || normalize(el.getAttribute('title'));
  }

  function safeDestination(el) {
    if (el.matches('a[href]')) return ['http:', 'https:'].includes(el.protocol);
    if (el.form && ['submit', 'image'].includes(el.type)) {
      const url = el.hasAttribute('formaction') ? el.formAction : el.form.action;
      return typeof url === 'string' && /^https?:\/\//i.test(url);
    }
    return true;
  }

  function describe(el) {
    const kind = role(el);
    if (!kind) return;
    const flags = [];
    const actions = [];
    const disabled = el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]');
    const readonly = el.readOnly || el.matches('[aria-readonly="true"]');
    if (disabled) flags.push('disabled');
    if (readonly) flags.push('readonly');
    if (el.type === 'password') flags.push('password');
    if (el.checked || el.matches('[aria-checked="true"]')) flags.push('checked');
    if (el.matches('[aria-selected="true"]')) flags.push('selected');
    if (el.hasAttribute('aria-expanded')) flags.push(el.ariaExpanded === 'true' ? 'expanded' : 'collapsed');
    if (el.matches('textarea,input') && ['textarea', 'text', 'search'].includes(el.type)) {
      flags.push(el.value ? 'nonempty' : 'empty');
      if (!disabled && !readonly) actions.push('fill');
    }
    if (!disabled && ['link', 'button', 'checkbox', 'radio', 'switch', 'tab'].includes(kind)
      && typeof el.click === 'function' && !el.matches('input[type=file],input[type=password]')
      && safeDestination(el)) actions.push('click');
    return { kind, name: name(el), flags, actions };
  }

  function extract(root, register, interactive) {
    const lines = [];
    let remaining = 120000;
    let truncated = false;
    let pending = '';
    let prefix = '';
    function emit(line) {
      if (!line || truncated) return;
      remaining -= line.length + 1;
      if (remaining < 0) truncated = true;
      else lines.push(line);
    }
    function flush() {
      const value = normalize(pending);
      if (value && !interactive) emit(prefix + escape(value));
      pending = prefix = '';
    }
    function visit(node) {
      if (truncated) return;
      if (node.nodeType === Node.TEXT_NODE) {
        pending += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || hidden(node)) return;
      const info = describe(node);
      if (info) {
        if (!node.getClientRects().length) return;
        if (register) {
          flush();
          const ref = register(node, info);
          emit([ref, info.kind, JSON.stringify(escape(info.name)), ...info.flags, ...info.actions].join(' '));
        } else if (!node.matches(fields)) pending += ` ${info.name} `;
        return;
      }
      if (node.matches('iframe,canvas')) {
        flush();
        if (!interactive) emit(`[${node.localName} 未读取]`);
        return;
      }
      if (node.matches('pre')) {
        flush();
        if (!interactive) emit('```\n' + text(node).trimEnd().split('\n').map(escape).join('\n') + '\n```');
        return;
      }
      const block = node.matches('br,hr') || !getComputedStyle(node).display.startsWith('inline');
      if (block) flush();
      if (node.matches('h1,h2,h3,h4,h5,h6')) prefix = '#'.repeat(Number(node.localName[1])) + ' ';
      if (node.matches('li')) prefix = '- ';
      if (node.matches('td,th')) prefix = '| ';
      for (const child of node.childNodes) {
        visit(child);
        if (truncated) break;
      }
      if (block) flush();
    }
    if (root) visit(root);
    flush();
    return { markdown: lines.join('\n'), truncated };
  }

  globalThis.ycuSemantic = { normalize, visible, text, describe, extract };
})();
