// Small DOM and formatting helpers shared by all modules.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Create an element: el('button', {class: 'btn', text: 'Go', onclick: fn}, child1, child2) */
export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  e.append(...children.filter(c => c !== null && c !== undefined && c !== false));
  return e;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function svgEl(tag, attrs = {}) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

/** Length in µm -> "12.3 µm" / "1.234 mm". Without a pixel size, falls back to pixels. */
export function fmtLength(um, px) {
  if (um === null || um === undefined) return `${Math.round(px)} px`;
  return um >= 1000 ? `${+(um / 1000).toFixed(um >= 10000 ? 2 : 3)} mm` : `${+um.toFixed(um < 10 ? 2 : 1)} µm`;
}

/** Area in µm² -> "123 µm²" / "0.123 mm²". Without a pixel size, falls back to px². */
export function fmtArea(um2, px2) {
  if (um2 === null || um2 === undefined) return `${Math.round(px2).toLocaleString()} px²`;
  return um2 >= 1e5 ? `${(um2 / 1e6).toFixed(4)} mm²` : `${Math.round(um2).toLocaleString()} µm²`;
}

let statusTimer = 0;
/** Short message in the top bar. kind: 'info' | 'ok' | 'error'. */
export function status(msg, kind = 'info', ms = kind === 'error' ? 8000 : 4000) {
  const s = $('#status');
  s.textContent = msg;
  s.dataset.kind = kind;
  clearTimeout(statusTimer);
  if (ms) statusTimer = setTimeout(() => { s.textContent = ''; }, ms);
}

export function debounce(fn, ms) {
  let t = 0;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);

const NON_TEXT_INPUTS = new Set(['range', 'checkbox', 'radio', 'color', 'button', 'submit', 'file']);

/** True when a key press is meant for a text field (or a slider's arrow keys), not for app shortcuts. */
export function isTyping(e) {
  const t = e.target;
  if (!t) return false;
  if (t.tagName === 'INPUT' && NON_TEXT_INPUTS.has(t.type)) return t.type === 'range' && e.key.startsWith('Arrow');
  return t.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName);
}

/** Load a classic script, trying each URL in turn (CDN fallback). */
export async function loadScript(urls) {
  let last;
  for (const src of urls) {
    try {
      await new Promise((ok, fail) => {
        const s = el('script', { src });
        s.onload = ok;
        s.onerror = () => { s.remove(); fail(new Error(`Could not load ${src}`)); };
        document.head.append(s);
      });
      return;
    } catch (e) { last = e; }
  }
  throw last;
}
