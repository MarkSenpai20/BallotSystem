/* common.js — shared client runtime: DOM helpers, API, theme, toasts, modals,
   connection state, and the local half of the refresh-recovery system. */
(function (global) {
  'use strict';

  /* ---------------- DOM ---------------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else if (key === 'html') node.innerHTML = value;
      else if (key in node && key !== 'list') node[key] = value;
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  /** Never build markup from user text with innerHTML. */
  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const initials = (name) =>
    String(name || '?')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0] || '')
      .join('')
      .toUpperCase() || '?';

  /* ---------------- API ---------------- */
  class ApiError extends Error {
    constructor(message, status, field) {
      super(message);
      this.status = status;
      this.field = field;
    }
  }

  async function api(path, options = {}) {
    const config = { credentials: 'same-origin', headers: {}, ...options };
    if (config.body !== undefined && !(config.body instanceof FormData)) {
      config.headers['Content-Type'] = 'application/json';
      config.body = JSON.stringify(config.body);
      config.method = config.method || 'POST';
    }
    let response;
    try {
      response = await fetch(path, config);
    } catch {
      throw new ApiError('Cannot reach the server. Check that it is still running.', 0);
    }
    const type = response.headers.get('content-type') || '';
    if (!type.includes('application/json')) {
      if (!response.ok) throw new ApiError(`Request failed (${response.status}).`, response.status);
      return response;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(data.error || `Request failed (${response.status}).`, response.status, data.field);
    return data;
  }

  api.get = (path) => api(path);
  api.post = (path, body) => api(path, { method: 'POST', body: body ?? {} });
  api.patch = (path, body) => api(path, { method: 'PATCH', body: body ?? {} });
  api.del = (path) => api(path, { method: 'DELETE' });
  api.upload = (path, formData) => api(path, { method: 'POST', body: formData });

  /* ---------------- Toasts ---------------- */
  function toast(message, kind = '', ms = 4200) {
    let host = $('#toasts');
    if (!host) {
      host = el('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
      document.body.append(host);
    }
    const node = el('div', { class: `toast ${kind}` }, message);
    host.append(node);
    const remove = () => {
      node.classList.add('out');
      setTimeout(() => node.remove(), 260);
    };
    const timer = setTimeout(remove, ms);
    node.addEventListener('click', () => {
      clearTimeout(timer);
      remove();
    });
    return node;
  }
  toast.ok = (m, ms) => toast(m, 'ok', ms);
  toast.bad = (m, ms) => toast(m, 'bad', ms || 6000);
  toast.warn = (m, ms) => toast(m, 'warn', ms);

  /* ---------------- Modal ---------------- */
  let openModals = 0;

  /**
   * @returns {{close:Function, node:HTMLElement, body:HTMLElement}}
   */
  function modal({ title, subtitle, body, actions = [], size, dismissible = true, onClose }) {
    const bodyNode = el('div', { class: 'modal-body' });
    if (typeof body === 'string') bodyNode.textContent = body;
    else if (body) bodyNode.append(body);

    const foot = el('div', { class: 'modal-foot' });
    const backdrop = el('div', { class: 'modal-backdrop', role: 'dialog', 'aria-modal': 'true' });
    const lastFocus = document.activeElement;

    function close() {
      backdrop.remove();
      openModals = Math.max(0, openModals - 1);
      if (!openModals) document.body.style.overflow = '';
      document.removeEventListener('keydown', onKey);
      if (lastFocus && lastFocus.focus) lastFocus.focus();
      if (onClose) onClose();
    }

    for (const action of actions) {
      if (!action) continue;
      foot.append(
        el(
          'button',
          {
            class: `btn ${action.kind || ''}`,
            type: 'button',
            onclick: async (event) => {
              if (action.onClick) {
                const result = await action.onClick(event, { close });
                if (result === false) return;
              }
              if (action.keepOpen !== true) close();
            },
          },
          action.label
        )
      );
    }

    const head = el(
      'div',
      { class: 'modal-head' },
      el('div', { class: 'stack', style: { gap: '0.15rem', flex: '1' } },
        el('h2', { style: { fontSize: '1.12rem' } }, title || ''),
        subtitle ? el('p', { class: 'muted', style: { fontSize: '0.9rem' } }, subtitle) : null
      ),
      dismissible ? el('button', { class: 'btn ghost icon', type: 'button', 'aria-label': 'Close', onclick: close }, '✕') : null
    );

    const dialog = el('div', { class: 'modal', style: size ? { width: `min(${size}, 100%)` } : null }, head, bodyNode, actions.length ? foot : null);
    backdrop.append(dialog);

    if (dismissible) {
      backdrop.addEventListener('mousedown', (event) => {
        if (event.target === backdrop) close();
      });
    }
    function onKey(event) {
      if (event.key === 'Escape' && dismissible) close();
      if (event.key === 'Tab') {
        const focusable = $$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', dialog).filter((n) => !n.disabled && n.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener('keydown', onKey);

    document.body.append(backdrop);
    openModals += 1;
    document.body.style.overflow = 'hidden';
    setTimeout(() => {
      const target = $('[data-autofocus]', dialog) || $('button.primary, button.brand', foot) || $('button', dialog);
      target?.focus();
    }, 30);

    return { close, node: backdrop, body: bodyNode };
  }

  function confirmDialog({ title, message, confirmLabel = 'Confirm', kind = 'primary', danger = false, requirePhrase = null }) {
    return new Promise((resolve) => {
      let input = null;
      const content = el('div', { class: 'stack' }, el('p', {}, message));
      if (requirePhrase) {
        input = el('input', { class: 'input mono', placeholder: requirePhrase, 'data-autofocus': '' });
        content.append(el('p', { class: 'faint' }, `Type ${requirePhrase} to continue.`), input);
      }
      let settled = false;
      modal({
        title,
        body: content,
        actions: [
          { label: 'Cancel', onClick: () => { settled = true; resolve(false); } },
          {
            label: confirmLabel,
            kind: danger ? 'danger' : kind,
            onClick: () => {
              if (requirePhrase && input.value.trim() !== requirePhrase) {
                input.classList.add('error');
                toast.bad(`Type "${requirePhrase}" exactly to confirm.`);
                return false;
              }
              settled = true;
              resolve(true);
            },
          },
        ],
        onClose: () => { if (!settled) resolve(false); },
      });
    });
  }

  /* ---------------- Theme ---------------- */
  const THEME_KEY = 'ballot.theme';

  function applyTheme(theme) {
    const value = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', value);
    try {
      localStorage.setItem(THEME_KEY, value);
    } catch {
      /* private mode */
    }
    const meta = $('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', value === 'dark' ? '#071426' : '#0b3d91');
    document.dispatchEvent(new CustomEvent('themechange', { detail: { theme: value } }));
    return value;
  }

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') || 'light';
  }

  function initTheme(preferred) {
    let theme = preferred;
    if (!theme) {
      try {
        theme = localStorage.getItem(THEME_KEY);
      } catch {
        theme = null;
      }
    }
    if (!theme) theme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    return applyTheme(theme);
  }

  /* ---------------- Local persistence (refresh fallback) ---------------- */
  const store = {
    get(key, fallback = null) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        /* quota / private mode — the server-side draft still covers us */
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    },
  };

  /* ---------------- Connection banner ---------------- */
  function netBanner(message) {
    let node = $('#net-banner');
    if (!node) {
      node = el('div', { id: 'net-banner', role: 'status' });
      document.body.prepend(node);
    }
    if (message) {
      node.textContent = message;
      node.classList.add('show');
    } else {
      node.classList.remove('show');
    }
  }

  /* ---------------- Socket ---------------- */
  /**
   * Wraps socket.io with the reconnect messaging both consoles need. If the
   * socket library is unavailable the app still works — it just polls instead.
   */
  function connect(handlers = {}) {
    if (typeof io === 'undefined') {
      console.warn('socket.io unavailable — falling back to polling');
      const timer = setInterval(async () => {
        try {
          const state = await api.get('/api/state');
          handlers.state?.(state);
        } catch {
          /* keep trying */
        }
      }, 15000);
      return { disconnect: () => clearInterval(timer), emit: () => {}, polling: true };
    }

    const socket = io({
      // Try WebSocket first: on a slow link the polling handshake costs several
      // round trips before the first byte of useful data moves.
      transports: ['websocket', 'polling'],
      reconnectionDelay: 800,
      reconnectionDelayMax: 8000,
      timeout: 12000,
    });
    let wasDisconnected = false;

    socket.on('connect', () => {
      netBanner(null);
      if (wasDisconnected) {
        toast.ok('Reconnected.');
        handlers.reconnect?.();
      }
      wasDisconnected = false;
      handlers.connect?.(socket);
    });
    socket.on('disconnect', () => {
      wasDisconnected = true;
      netBanner('Connection lost — trying to reconnect…');
      handlers.disconnect?.();
    });
    socket.on('connect_error', () => {
      wasDisconnected = true;
      netBanner('Connection lost — trying to reconnect…');
    });
    for (const [event, handler] of Object.entries(handlers)) {
      if (['connect', 'disconnect', 'reconnect'].includes(event)) continue;
      socket.on(event, handler);
    }
    // Socket.IO already pings; this only refreshes the SQL session clock, so it
    // can be rare. At 8s it was the most frequent traffic in an idle room.
    const heartbeat = setInterval(() => socket.connected && socket.emit('heartbeat'), 45000);
    window.addEventListener('pagehide', () => clearInterval(heartbeat));
    return socket;
  }

  /* ---------------- Images ---------------- */
  /**
   * Shrink a picture in the browser before it is ever uploaded.
   *
   * A phone camera JPEG is commonly 3–5 MB. Nothing here displays one larger
   * than a few hundred pixels, so sending the original wastes the voter's
   * upload — the slowest direction on a mobile link — and then wastes it again
   * on every device that later downloads it.
   *
   * Falls back to the untouched file if anything is unsupported.
   */
  async function shrinkImage(file, { maxSize = 640, quality = 0.82 } = {}) {
    if (!file || !file.type?.startsWith('image/')) return file;
    // SVG and GIF do not survive a canvas round trip (vector / animation).
    if (file.type === 'image/svg+xml' || file.type === 'image/gif') return file;
    if (typeof createImageBitmap !== 'function' || typeof HTMLCanvasElement === 'undefined') return file;

    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height));
      // Already small and already compact: leave it alone.
      if (scale === 1 && file.size < 220 * 1024) {
        bitmap.close?.();
        return file;
      }

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close?.();

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (!blob || blob.size >= file.size) return file; // no win, keep the original
      const name = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
      return new File([blob], name, { type: 'image/jpeg', lastModified: Date.now() });
    } catch {
      return file;
    }
  }

  /* ---------------- Misc ---------------- */
  function debounce(fn, ms = 300) {
    let timer = null;
    const wrapped = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
    wrapped.flush = (...args) => {
      clearTimeout(timer);
      fn(...args);
    };
    wrapped.cancel = () => clearTimeout(timer);
    return wrapped;
  }

  function timeAgo(ms) {
    if (!ms) return 'never';
    const diff = Date.now() - Number(ms);
    if (diff < 45000) return 'just now';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours} hr ago`;
    return new Date(Number(ms)).toLocaleDateString();
  }

  const formatDate = (ms) => (ms ? new Date(Number(ms)).toLocaleString() : '—');

  /** Small helper for the avatar fallback: a coloured circle with initials. */
  function avatarNode(src, name, size = 44) {
    if (src) {
      return el('img', { class: 'avatar', src, alt: '', style: { width: size + 'px', height: size + 'px' }, onerror(e) { e.target.replaceWith(avatarNode('', name, size)); } });
    }
    return el(
      'div',
      {
        class: 'avatar',
        style: {
          width: size + 'px',
          height: size + 'px',
          display: 'grid',
          placeItems: 'center',
          fontWeight: '700',
          fontSize: Math.round(size * 0.36) + 'px',
          color: 'var(--brand)',
          background: 'var(--brand-soft)',
        },
        'aria-hidden': 'true',
      },
      initials(name)
    );
  }

  global.App = {
    $,
    $$,
    el,
    esc,
    initials,
    api,
    ApiError,
    toast,
    modal,
    confirmDialog,
    applyTheme,
    currentTheme,
    initTheme,
    store,
    connect,
    netBanner,
    debounce,
    timeAgo,
    formatDate,
    avatarNode,
    shrinkImage,
  };
})(window);
