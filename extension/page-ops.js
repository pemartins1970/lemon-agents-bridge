// These functions run inside the page through chrome.scripting.executeScript.
// Keep each one self-contained: it is serialized and injected, it cannot use imports.

export function inSnapshot() {
  const SEL =
    'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="checkbox"],[role="tab"],[role="menuitem"],[role="switch"],[contenteditable="true"],[onclick]';
  const stamp = Date.now().toString(36);
  let generated = 0;
  const nodes = new Map();
  const root = { role: 'document', name: (document.title || '').slice(0, 120), children: [] };

  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      return 'textbox';
    }
    return 'generic';
  };

  const nameOf = (el) => {
    // A visible <label> is the accessible name for most form fields.
    const labelText = el.labels && el.labels.length ? Array.from(el.labels).map((label) => label.innerText).join(' ') : '';
    const candidates = [
      el.getAttribute('aria-label'),
      el.getAttribute('alt'),
      labelText,
      el.getAttribute('placeholder'),
      el.getAttribute('title'),
      el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value : '',
      el.innerText,
      el.textContent,
      el.getAttribute('name'),
      el.id,
    ];
    for (const value of candidates) {
      const text = (value || '').replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 120);
    }
    return '';
  };

  for (const el of document.querySelectorAll(SEL)) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const visible = style.display !== 'none' && style.visibility !== 'hidden' && !(rect.width === 0 && rect.height === 0);
    if (!visible) continue;

    if (!el.dataset.agentUid) el.dataset.agentUid = `${stamp}-${++generated}`;
    const node = {
      uid: `[data-agent-uid="${el.dataset.agentUid}"]`,
      role: roleOf(el),
      name: nameOf(el),
      tag: el.tagName.toLowerCase(),
    };
    if (el.tagName === 'INPUT' && el.type) node.type = el.type;
    if (el.type === 'checkbox' || el.type === 'radio') node.checked = Boolean(el.checked);
    if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') && typeof el.value === 'string') {
      node.value = el.value.slice(0, 200);
    }
    if (el.disabled) node.disabled = true;
    if (typeof el.href === 'string' && el.href) node.href = el.href.slice(0, 300);
    nodes.set(el, node);
  }

  for (const [el, node] of nodes) {
    let parent = el.parentElement;
    let placed = false;
    while (parent) {
      const parentNode = nodes.get(parent);
      if (parentNode) {
        parentNode.children = parentNode.children || [];
        parentNode.children.push(node);
        placed = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (!placed) root.children.push(node);
  }

  return {
    url: location.href,
    title: document.title,
    count: nodes.size,
    tree: root,
  };
}

// innerText is empty when the page has no rendered text (headless shells, some sandboxes),
// so fall back to textContent.
export function inPageText() {
  const body = document.body;
  const rendered = body ? body.innerText : '';
  const text = rendered && rendered.trim() ? rendered : body ? body.textContent || '' : '';
  return { url: location.href, text, truncated: text.length > 100000 };
}

export function inPageHtml(selector) {
  let el;
  if (selector) {
    el = document.querySelector(selector);
    if (!el) return { error: 'Element not found: ' + selector };
  }
  const html = el ? el.outerHTML : document.documentElement.outerHTML;
  return { url: location.href, html: html.slice(0, 200000), truncated: html.length > 200000 };
}

export function inClick(selector) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: 'Element not found: ' + selector };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  el.click();
  return { ok: true, tag: el.tagName.toLowerCase(), name: (el.innerText || el.value || '').slice(0, 80) };
}

export function inType(selector, text, submit) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: 'Element not found: ' + selector };
  el.focus();
  el.scrollIntoView({ block: 'center' });

  if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
  } else if (el.tagName === 'SELECT') {
    el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  if (submit) {
    if (el.form && typeof el.form.requestSubmit === 'function') {
      el.form.requestSubmit();
    } else {
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', opts));
      el.dispatchEvent(new KeyboardEvent('keyup', opts));
    }
  }
  return { ok: true, submitted: Boolean(submit), tag: el.tagName.toLowerCase() };
}

export function inKey(key) {
  const el = document.activeElement || document.body;
  if (!el) return { ok: false, error: 'No element has focus' };
  const codes = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Backspace: 8 };
  const opts = { key, code: key, keyCode: codes[key] || 0, which: codes[key] || 0, bubbles: true, cancelable: true };
  const down = new KeyboardEvent('keydown', opts);
  el.dispatchEvent(down);
  el.dispatchEvent(new KeyboardEvent('keyup', opts));
  if (key === 'Enter' && !down.defaultPrevented && el.form && typeof el.form.requestSubmit === 'function') {
    el.form.requestSubmit();
  }
  return { ok: true, activeTag: el.tagName.toLowerCase() };
}

export function inScroll(x, y) {
  window.scrollTo({ left: x, top: y, behavior: 'auto' });
  return { ok: true, x: window.scrollX, y: window.scrollY };
}

export function inWaitFor(selector, text) {
  if (selector) {
    const el = document.querySelector(selector);
    if (el) return { found: true };
    return { found: false };
  }
  if (text) {
    const body = document.body;
    const rendered = body ? body.innerText : '';
    const haystack = rendered && rendered.trim() ? rendered : body ? body.textContent || '' : '';
    return { found: haystack.includes(text) };
  }
  return { found: false };
}

export function inExtract(selector, attr) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: 'Element not found: ' + selector };
  if (!attr || attr === 'text') {
    const text = (el.innerText || '').trim() || (el.textContent || '').trim();
    return { ok: true, value: text.slice(0, 20000), truncated: text.length > 20000 };
  }
  if (attr === 'html') {
    const html = el.innerHTML || '';
    return { ok: true, value: html.slice(0, 200000), truncated: html.length > 200000 };
  }
  return { ok: true, value: el.getAttribute(attr) };
}