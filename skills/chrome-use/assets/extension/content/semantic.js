// Loaded only into the extension's isolated world, never the page's window.
(() => {
  const skip = 'script,style,noscript,template,[hidden],[aria-hidden="true" i],input[type=hidden]';
  const fields = 'input,textarea,select';
  const normalize = text => (text ?? '').replace(/\s+/g, ' ').trim();
  const escape = text => text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[\\`*_{}[\]<>#|@]/g, '\\$&');

  class TraversalError extends Error {}

  function cached(compute) {
    const values = new WeakMap();
    return (node, depth) => {
      if (!values.has(node)) values.set(node, compute(node, depth));
      return values.get(node);
    };
  }

  // One synchronous observation, including its labels, reference contexts and frames.
  // Never retain these caches across probes or a page event handler.
  function observe(deadline) {
    let visits = 0;
    function check() {
      if (Date.now() >= deadline) throw new TraversalError('TIMEOUT');
    }
    function step(depth = 0) {
      if (++visits > 100_000 || depth > 128) {
        check();
        throw new TraversalError('DOM_LIMIT');
      }
      if (visits % 128 === 0) check();
    }
    const style = cached(el => getComputedStyle(el));
    const hidden = cached(el => {
      if (el.matches(skip) || (el.parentElement?.matches('details:not([open])')
        && !el.matches('summary:first-of-type'))) return true;
      const css = style(el);
      return css.display === 'none' || css.visibility !== 'visible' || css.opacity === '0'
        || css.contentVisibility === 'hidden';
    });
    const rendered = cached(el => !!el.getClientRects().length);
    function visible(el, doc = document) {
      if (!el.isConnected || el.ownerDocument !== doc || !rendered(el)) return false;
      let depth = 0;
      for (let parent = el; parent; parent = parent.parentElement) {
        step(depth++);
        if (hidden(parent)) return false;
      }
      return true;
    }

    // Never expose a form value, including a textarea's initial text child.
    const subtree = cached((node, depth) => {
      if (node.nodeType === Node.TEXT_NODE) return node.data;
      if (node.nodeType !== Node.ELEMENT_NODE || hidden(node) || node.matches(fields) || node.localName === 'iframe') return '';
      if (node.localName === 'br') return '\n';
      let content = '';
      for (const child of node.childNodes) content += text(child, depth + 1);
      return style(node).display.startsWith('inline') ? content : `\n${content}\n`;
    });
    function text(node, depth = 0) {
      step(depth);
      return subtree(node, depth);
    }
    const name = cached((el, depth = 0) => {
      let labelled = '';
      for (const id of normalize(el.getAttribute('aria-labelledby')).split(' ')) {
        if (!id) continue;
        step();
        const label = el.ownerDocument.getElementById(id);
        if (label) labelled += ' ' + text(label);
      }
      return normalize(labelled) || normalize(el.getAttribute('aria-label'))
        || normalize(Array.from(el.labels ?? [], label => text(label)).join(' ')) || normalize(text(el, depth))
        || (isInputButton(el) && normalize(el.value))
        || normalize(el.getAttribute('alt')) || normalize(el.getAttribute('placeholder'))
        || normalize(el.getAttribute('title'));
    });
    return { check, step, style, hidden, rendered, visible, text, name };
  }

  function readingRoot(dom, doc) {
    for (const el of doc.querySelectorAll('main,[role=main]')) {
      dom.step();
      if (dom.visible(el, doc)) return el;
    }
    return doc.body;
  }

  // Check the live document, not src: redirects and sandboxing can change
  // what is accessible. Never follow a URL or inject into a child frame.
  function frameRoot(dom, frame) {
    let doc;
    try {
      if (!frame.clientWidth || !frame.clientHeight) return;
      doc = frame.contentDocument;
      const url = doc?.location;
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin
        || (url.hostname.replace(/\.$/, '') === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname))
        || doc.readyState === 'loading' || !doc.body || dom.hidden(doc.documentElement)) return;
    } catch { return; } // An inaccessible child does not invalidate its parent.
    dom.check();
    return readingRoot(dom, doc);
  }

  // Only these native input types display their value as a button caption.
  function isInputButton(el) {
    return el.localName === 'input' && ['button', 'reset', 'submit'].includes(el.type);
  }

  function role(el) {
    const aria = el.getAttribute('role');
    if (['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'textbox', 'combobox'].includes(aria)) return aria;
    if (el.matches('a[href]')) return 'link';
    if (isInputButton(el) || el.matches('button,summary,input[type=image]')) return 'button';
    if (el.matches('input:is([type=checkbox],[type=radio])')) return el.type;
    if (el.matches('select')) return 'combobox';
    if (el.matches('textarea,input:is([type=text],[type=search],[type=password],[type=email],[type=url],[type=tel],:not([type]))')) return 'textbox';
    if (el.matches('input')) return 'input';
  }

  function hasVisibleControl(dom, root) {
    dom.check();
    for (const el of root.querySelectorAll('a[href],button,summary,input,textarea,select,[role]')) {
      dom.step();
      if (role(el) && dom.visible(el)) return true;
    }
    return false;
  }

  function safeDestination(el) {
    if (el.matches('a[href]')) return ['http:', 'https:'].includes(el.protocol);
    if (el.form && ['submit', 'image'].includes(el.type)) {
      const url = el.hasAttribute('formaction') ? el.formAction : el.form.action;
      return typeof url === 'string' && /^https?:\/\//i.test(url);
    }
    return true;
  }

  // Option labels are snapshot metadata, never part of read/wait or ancestor text.
  function choicesFor(dom, el, flags) {
    const choices = new Map();
    if (el.options.length > 500) {
      flags.push('options-omitted');
      return choices;
    }
    for (const option of el.options) {
      dom.step();
      const group = option.closest('optgroup');
      if (dom.hidden(option) || (group && dom.hidden(group))) continue;
      const label = normalize(option.label);
      if (!label) continue;
      const token = `o${option.index + 1}`;
      const disabled = option.matches(':disabled') || option.closest('[inert],[aria-disabled="true"]');
      const prefix = group?.label ? `${normalize(group.label)} / ` : '';
      const caption = JSON.stringify(escape(prefix + label));
      flags.push(`${token}:${caption}${option.selected ? ' selected' : ''}${disabled ? ' disabled' : ''}`);
      if (!disabled) choices.set(token, { option, value: option.value });
    }
    return choices;
  }

  function describe(dom, el, withChoices = true, depth = 0) {
    const kind = role(el);
    if (!kind) return;
    const flags = [];
    const actions = [];
    const disabled = el.matches(':disabled') || el.closest('[inert],[aria-disabled="true"]');
    const readonly = el.readOnly || el.matches('[aria-readonly="true"]');
    if (disabled) flags.push('disabled');
    if (readonly) flags.push('readonly');
    if (el.type === 'password') flags.push('password');
    if (el.matches('input:is([type=checkbox],[type=radio])')) {
      // Native activation toggles the live property, not the ARIA attribute.
      const mixed = el.type === 'checkbox' && el.indeterminate;
      flags.push(mixed ? 'mixed' : el.checked ? 'checked' : 'unchecked');
      if (!disabled && !readonly && !mixed) {
        actions.push('check');
        if (el.type === 'checkbox') actions.push('uncheck');
      }
    } else if (el.matches('[aria-checked="true"]')) flags.push('checked');
    if (el.matches('[aria-selected="true"]')) flags.push('selected');
    if (el.hasAttribute('aria-expanded')) flags.push(el.ariaExpanded === 'true' ? 'expanded' : 'collapsed');
    if (el.matches('textarea,input') && ['textarea', 'text', 'search'].includes(el.type)) {
      flags.push(el.value ? 'nonempty' : 'empty');
      if (!disabled && !readonly) actions.push('fill');
    }
    let choices;
    if (withChoices && el.matches('select') && !el.multiple && !disabled && !readonly) {
      choices = choicesFor(dom, el, flags);
      if (choices.size) actions.push('select');
    }
    if (!disabled && !el.matches('input[type=file],input[type=password]') && safeDestination(el)) {
      if (['link', 'button', 'checkbox', 'radio', 'switch', 'tab'].includes(kind)
        && typeof el.click === 'function' && !choices) actions.push('click');
      actions.push('press', 'hover');
    }
    return { kind, name: dom.name(el, depth), flags, actions, choices };
  }

  const maxChars = 120000;

  // Compare only rendered semantics. Page-supplied @ signs are escaped, so
  // only a reference generated by the extractor can match this prefix.
  function diff(previous, current) {
    const lines = value => value ? value.split('\n') : [];
    const old = lines(previous);
    const next = lines(current);
    const key = line => line.replace(/^@s[a-z0-9]+:e\d+ /, '');
    const a = old.map(key);
    const b = next.map(key);
    let start = 0, endA = a.length, endB = b.length;
    while (start < endA && start < endB && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

    // Longest common subsequence of the changed middle. Bound both work and
    // memory; a full snapshot is preferable to a noisy or partial patch.
    const width = endB - start + 1;
    const cells = (endA - start + 1) * width;
    if (cells > 1_000_000) return null;
    const lcs = new Uint32Array(cells);
    for (let i = endA - 1; i >= start; i--) {
      for (let j = endB - 1; j >= start; j--) {
        const k = (i - start) * width + j - start;
        lcs[k] = a[i] === b[j] ? 1 + lcs[k + width + 1] : Math.max(lcs[k + width], lcs[k + 1]);
      }
    }
    const changes = [];
    let i = start, j = start;
    while (i < endA || j < endB) {
      const k = (i - start) * width + j - start;
      if (i < endA && j < endB && a[i] === b[j]) { i++; j++; }
      else if (j === endB || (i < endA && lcs[k + width] >= lcs[k + 1])) changes.push('- ' + old[i++]);
      else changes.push('+ ' + next[j++]);
    }
    const markdown = changes.join('\n');
    return markdown.length > maxChars ? null : markdown;
  }

  // Cut only between code points and outside a Markdown escape. Both take
  // at most two UTF-16 units, so even the smallest page can make progress.
  function safeEnd(value, start, end) {
    if (value.codePointAt(end - 1) > 0xffff) return end - 1;
    let i = end;
    while (i > start && value[i - 1] === '\\') i--;
    return end - (end - i) % 2;
  }

  function readChunk(value, start, limit) {
    if (value.length - start <= limit) return value.slice(start);
    // Prefer a nearby line break, retaining it for lossless concatenation.
    const newline = value.slice(start, start + limit).lastIndexOf('\n');
    const end = newline + 1 >= limit / 2 ? start + newline + 1 : safeEnd(value, start, start + limit);
    return value.slice(start, end);
  }

  // Only unmatched leading context needs buffering. Lines already emitted as
  // trailing context never need to be included a second time.
  function contextFilter({ text, context = 0 }, emit) {
    const needle = normalize(text);
    const before = [];
    let after = 0;
    return (value, prefix = '') => {
      const line = prefix + escape(value);
      if (normalize(value).includes(needle)) {
        for (const previous of before) emit(previous);
        before.length = 0;
        emit(line);
        after = context;
      } else if (after) {
        emit(line);
        after--;
      } else if (context) {
        before.push(line);
        if (before.length > context) before.shift();
      }
    };
  }

  // Compact only the interactive listing. Keep full names for matching, identity and diff.
  function shortName(value) {
    if (value.length <= 80) return value;
    let end = 0;
    for (let i = 0; i < 80 && end < value.length; i++) end += value.codePointAt(end) > 0xffff ? 2 : 1;
    return end < value.length ? value.slice(0, end) + '…' : value;
  }

  function extract(dom, root, { register, interactive, paged, frames, controls, findText } = {}) {
    const wantedName = normalize(controls?.name);
    const compact = interactive && !controls;
    let previousLink;
    const filter = findText && contextFilter(findText, emit);
    let satisfied = false;
    const lines = [];
    let remaining = paged ? 4_000_000 : maxChars - 1;
    let truncated = false;
    let frameCount = 0;
    let pending = '';
    let prefix = '';
    function emit(line) {
      if (!line || truncated) return;
      if (lines.length) remaining--; // separator
      if (line.length > remaining) {
        truncated = true;
        if (paged && remaining > 0) lines.push(line.slice(0, safeEnd(line, 0, remaining)));
        return;
      }
      lines.push(line);
      remaining -= line.length;
    }
    function flush() {
      const value = normalize(pending);
      if (value && !interactive) {
        if (filter) filter(value, prefix);
        else emit(prefix + escape(value));
      }
      pending = prefix = '';
    }
    function visit(node, depth = 0, frameDepth = 0) {
      if (truncated) return;
      dom.step(depth);
      if (node.nodeType === Node.TEXT_NODE) {
        if (!interactive) pending += node.data;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || dom.hidden(node)) return;
      if (frames && node.localName === 'iframe') {
        flush();
        const child = !truncated && frameDepth < 3 && frameCount < 32 && frameRoot(dom, node);
        if (!child) return emit('[iframe 未读取]');
        const id = ++frameCount;
        emit(`[iframe ${id}]`);
        visit(child, depth + 1, frameDepth + 1);
        flush();
        emit(`[/iframe ${id}]`);
        return;
      }
      const info = describe(dom, node, !!register, depth);
      if (info) {
        if (!dom.rendered(node)) return;
        if (controls) {
          if (controls.role && controls.role !== info.kind) return;
          if (wantedName && !(controls.exact ? info.name === wantedName : info.name.includes(wantedName))) return;
          if (!register) { satisfied = true; return; }
        }
        if (register) {
          flush();
          const ref = register(node, info);
          const name = compact ? shortName(info.name) : info.name;
          const link = compact && info.kind === 'link' && node.matches('a[href]') ? node.href : null;
          const sameLink = link && link === previousLink ? ['same-url'] : [];
          previousLink = link;
          emit([ref, info.kind, JSON.stringify(escape(name)), ...sameLink, ...info.flags, ...info.actions].join(' '));
        } else if (!node.matches(fields)) pending += ` ${info.name} `;
        return;
      }
      if (node.matches('iframe,canvas')) {
        flush();
        if (!interactive && !filter) emit(`[${node.localName} 未读取]`);
        return;
      }
      if (node.matches('pre')) {
        flush();
        if (filter) {
          for (const line of dom.text(node, depth).trimEnd().split('\n')) {
            if (line.trim()) filter(line);
            if (truncated) break;
          }
        } else if (!interactive) emit('```\n' + dom.text(node, depth).trimEnd().split('\n').map(escape).join('\n') + '\n```');
        return;
      }
      const block = node.matches('br,hr') || !dom.style(node).display.startsWith('inline');
      if (block) flush();
      if (node.matches('h1,h2,h3,h4,h5,h6')) prefix = '#'.repeat(Number(node.localName[1])) + ' ';
      if (node.matches('li')) prefix = '- ';
      if (node.matches('td,th')) prefix = '| ';
      for (const child of node.childNodes) {
        visit(child, depth + 1, frameDepth);
        if (truncated || satisfied) break;
      }
      if (block) flush();
    }
    dom.check();
    if (root) visit(root);
    flush();
    const result = controls && !register ? { satisfied } : { markdown: lines.join('\n'), truncated };
    dom.check();
    return result;
  }

  globalThis.ycuSemantic = { observe, TraversalError, normalize, hasVisibleControl, isInputButton, describe, extract, readingRoot, readChunk, diff };
})();
