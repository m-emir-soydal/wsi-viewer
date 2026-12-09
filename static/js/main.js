// App entry: loads the viewer libraries, lists slides, opens server examples (OpenSlide
// Deep Zoom tiles) and local files (decoded in the browser), and wires up the side panel.
import { $, $$, el, fmtBytes, status, debounce, isTyping, loadScript } from './util.js';
import { loadPref, savePref } from './store.js';
import { openLocalFile, LOCAL_ACCEPT } from './local-tiff.js';
import { SlideViewer } from './viewer.js';
import { Annotator } from './annotations.js';

const OSD = '6.1.1';
const GEOTIFF_TILESOURCE = '2.3.2';
const LIBS = [
  [`https://cdn.jsdelivr.net/npm/openseadragon@${OSD}/build/openseadragon/openseadragon.min.js`,
    `https://cdnjs.cloudflare.com/ajax/libs/openseadragon/${OSD}/openseadragon.min.js`],
  [`https://cdn.jsdelivr.net/npm/geotiff-tilesource@${GEOTIFF_TILESOURCE}/dist/geotiff-tilesource.min.js`,
    `https://unpkg.com/geotiff-tilesource@${GEOTIFF_TILESOURCE}/dist/geotiff-tilesource.min.js`],
];

const state = {
  server: [],   // [{id, name, size, vendor}] from /api/slides
  local: [],    // [{id: 'local:N', file}] opened in this tab
  current: null,
  openToken: 0,
  dispose: null,
};
const prefs = {
  tileFormat: loadPref('tileFormat', 'jpeg'),
  smoothing: loadPref('smoothing', true),
  navigator: loadPref('navigator', true),
};
let sv, ann;

// ---------- slide list ----------
function renderSlideSelect() {
  const sel = $('#slide-select');
  const groups = [];
  if (state.server.length) {
    groups.push(el('optgroup', { label: 'Examples (on server)' },
      ...state.server.map(s => el('option', { value: `srv:${s.id}`, text: `${s.name} · ${fmtBytes(s.size)}` }))));
  }
  if (state.local.length) {
    groups.push(el('optgroup', { label: 'From your computer (not uploaded)' },
      ...state.local.map(l => el('option', { value: l.id, text: `${l.file.name} · ${fmtBytes(l.file.size)}` }))));
  }
  if (!groups.length) groups.push(el('option', { value: '', text: 'No slide open', disabled: true }));
  sel.replaceChildren(...groups);
  sel.value = state.current?.id || '';
  sel.disabled = !state.server.length && !state.local.length;
}

async function openById(id, { keepView = false } = {}) {
  if (!id) return;
  if (id.startsWith('srv:')) return openServer(id.slice(4), { keepView });
  const entry = state.local.find(l => l.id === id);
  if (entry) return openLocal(entry);
}

function currentViewRect() {
  if (!sv?.hasImage()) return null;
  const vp = sv.vp, r = vp.viewportToImageRectangle(vp.getBounds());
  return [r.x, r.y, r.width, r.height];
}

async function openServer(sid, { keepView = false, view = null } = {}) {
  const token = ++state.openToken;
  const restore = view || (keepView ? currentViewRect() : null);
  status(`Opening ${sid}…`, 'info', 0);
  try {
    const r = await fetch(`/api/slides/${encodeURIComponent(sid)}`);
    const info = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(info.error || `HTTP ${r.status}`);
    if (token !== state.openToken) return;
    const fmt = prefs.tileFormat;
    const base = `/api/slides/${encodeURIComponent(sid)}/tiles`;
    await show({
      id: `srv:${sid}`, source: 'server', key: `srv:${sid}:${info.size}`,
      name: info.name, size: info.size, width: info.width, height: info.height,
      mpp: info.mpp_x, mppY: info.mpp_y, objective: info.objective, vendor: info.vendor,
      levels: info.levels, properties: info.properties,
      associated: info.associated.filter(n => n !== 'thumbnail').map(n => ({ name: n, url: `/api/slides/${encodeURIComponent(sid)}/associated/${encodeURIComponent(n)}` })),
    }, {
      width: info.width, height: info.height, tileSize: info.tile_size, tileOverlap: info.overlap,
      getTileUrl: (level, x, y) => `${base}/${level}/${x}_${y}.${fmt}`,
    }, token, restore);
  } catch (e) {
    if (token !== state.openToken) return;
    status(`Could not open ${sid}: ${e.message}`, 'error');
    resetIfEmpty();
  }
}

/** After a failed open the viewer may be empty: clear the UI so it doesn't show the old slide. */
function resetIfEmpty() {
  if (sv.hasImage()) { renderSlideSelect(); return; }
  state.current = null;
  ann.setSlide(null);
  $('#source-badge').hidden = true;
  $('#slide-info').replaceChildren();
  $('#assoc-section').hidden = true;
  $('#props').replaceChildren();
  $('#scalebar').hidden = true;
  $('#empty').hidden = false;
  renderSlideSelect();
}

async function openLocal(entry) {
  const token = ++state.openToken;
  status(`Reading ${entry.file.name} on this computer…`, 'info', 0);
  try {
    const res = await openLocalFile(entry.file);
    if (token !== state.openToken) { res.dispose?.(); return; }
    const f = entry.file;
    await show({
      ...res.info, id: entry.id, source: 'local', key: `local:${f.name}:${f.size}`,
      associated: res.associated,
    }, res.tileSource, token, null, res.dispose);
    if (res.info.warning) status(res.info.warning, 'error');
  } catch (e) {
    // Drop files that could not be opened from the list.
    state.local = state.local.filter(l => l !== entry);
    if (token !== state.openToken) return;
    status(e.message, 'error', 12000);
    resetIfEmpty();
  }
}

/** Open a tile source and switch the whole UI to this slide. */
async function show(slide, tileSource, token, restoreView, dispose) {
  await sv.open(tileSource);
  if (token !== state.openToken) { dispose?.(); return; }
  state.dispose?.();
  state.dispose = dispose || null;
  state.current = slide;
  sv.setSlide(slide);
  sv.setSmoothing(prefs.smoothing);
  if (restoreView) {
    const [x, y, w, h] = restoreView;
    sv.vp.fitBounds(sv.vp.imageToViewportRectangle(x, y, w, h), true);
  }
  renderSlideSelect();
  renderInfo(slide);
  renderSourceBadge(slide);
  $('#empty').hidden = true;
  $('#tile-format').disabled = slide.source !== 'server';
  writeHash();
  const n = await ann.setSlide(slide);
  if (token !== state.openToken) return;
  status(n ? `Opened ${slide.name}. Restored ${n} annotation(s) saved in this browser.` : `Opened ${slide.name}`, 'ok');
}

function renderSourceBadge(slide) {
  const b = $('#source-badge');
  b.hidden = false;
  b.dataset.source = slide.source;
  b.textContent = slide.source === 'server' ? 'Example · served by OpenSlide' : 'Local file · never uploaded';
  b.title = slide.source === 'server'
    ? 'This example slide is stored on the server and streamed as Deep Zoom tiles.'
    : 'This file is read directly from your computer by your browser. Its contents are not sent anywhere.';
}

// ---------- local files ----------
async function addLocalFiles(files) {
  const slides = [...files].filter(f => !/\.(geo)?json$/i.test(f.name));
  const geo = [...files].filter(f => /\.(geo)?json$/i.test(f.name));
  if (!slides.length) { for (const f of geo) await ann.importGeoJSON(f); return; }
  let first = null;
  for (const file of slides) {
    let entry = state.local.find(l => l.file.name === file.name && l.file.size === file.size);
    if (entry) entry.file = file;
    else { entry = { id: `local:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, file }; state.local.push(entry); }
    first ||= entry;
  }
  renderSlideSelect();
  await openLocal(first);
  // GeoJSON dropped together with a slide belongs to that slide.
  if (state.current?.id === first.id) for (const f of geo) await ann.importGeoJSON(f);
}

function bindDragAndDrop() {
  const overlay = $('#drop-overlay');
  let depth = 0;
  const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; overlay.hidden = false; } });
  addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; overlay.hidden = true; } });
  addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    overlay.hidden = true;
    addLocalFiles(e.dataTransfer.files);
  });
}

// ---------- info panel ----------
function renderInfo(s) {
  const physical = s.mpp ? `${(s.width * s.mpp / 1000).toFixed(2)} × ${(s.height * (s.mppY || s.mpp) / 1000).toFixed(2)} mm` : null;
  const rows = [
    ['File', s.name],
    ['Source', s.source === 'server' ? 'Example on the server (OpenSlide)' : 'Your computer (read in the browser, not uploaded)'],
    ['File size', fmtBytes(s.size)],
    ['Dimensions', `${s.width.toLocaleString()} × ${s.height.toLocaleString()} px`],
    ['Pixel size', s.mpp ? `${+s.mpp.toFixed(4)} × ${+(s.mppY || s.mpp).toFixed(4)} µm/px` : 'Unknown (measurements in pixels)'],
    ['Physical size', physical],
    ['Objective', s.objective ? `${s.objective}×` : 'Unknown'],
    ['Format', s.vendor || '—'],
    ['Pyramid levels', (s.levels || []).map(l => `${l.width.toLocaleString()}×${l.height.toLocaleString()} (÷${l.downsample})`).join('\n') || '—'],
  ].filter(([, v]) => v);
  $('#slide-info').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));

  const box = $('#assoc');
  box.replaceChildren();
  $('#assoc-section').hidden = !s.associated?.length;
  for (const a of s.associated || []) {
    const fig = el('figure', {}, el('figcaption', { text: a.name }));
    box.append(fig);
    if (a.url) {
      fig.prepend(el('a', { href: a.url, target: '_blank', rel: 'noopener', title: 'Open full size' }, el('img', { src: a.url, alt: a.name, loading: 'lazy' })));
    } else {
      a.render().then(c => { c.title = a.name; fig.prepend(c); }).catch(() => fig.append(el('p', { class: 'muted', text: 'Preview not available' })));
    }
  }
  renderProps();
}

function renderProps() {
  const q = $('#props-filter').value.trim().toLowerCase();
  const entries = Object.entries(state.current?.properties || {}).filter(([k, v]) => !q || k.toLowerCase().includes(q) || String(v).toLowerCase().includes(q));
  $('#props-count').textContent = `(${Object.keys(state.current?.properties || {}).length})`;
  $('#props').replaceChildren(...entries.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
}

// ---------- display settings ----------
function bindDisplay() {
  const sm = $('#smoothing');
  sm.checked = prefs.smoothing;
  sm.onchange = () => { prefs.smoothing = sm.checked; savePref('smoothing', sm.checked); sv.setSmoothing(sm.checked); sv.viewer.forceRedraw(); };

  const tf = $('#tile-format');
  tf.value = prefs.tileFormat;
  tf.onchange = () => {
    prefs.tileFormat = tf.value;
    savePref('tileFormat', tf.value);
    if (state.current?.source === 'server') openServer(state.current.id.slice(4), { keepView: true });
  };

  const nav = $('#show-navigator');
  nav.checked = prefs.navigator;
  sv.setNavigator(prefs.navigator);
  nav.onchange = () => { prefs.navigator = nav.checked; savePref('navigator', nav.checked); sv.setNavigator(nav.checked); };

  const adj = ['brightness', 'contrast', 'saturate'];
  const apply = () => {
    sv.setFilter(adj.map(k => `${k}(${$(`#adj-${k}`).value})`).join(' '));
    adj.forEach(k => { $(`#adj-${k}-out`).textContent = `${Math.round($(`#adj-${k}`).value * 100)}%`; });
  };
  adj.forEach(k => { $(`#adj-${k}`).oninput = apply; });
  $('#adj-reset').onclick = () => { adj.forEach(k => { $(`#adj-${k}`).value = 1; }); apply(); };
  apply();

  $('#snapshot').onclick = async () => {
    if (!state.current) return;
    try {
      await sv.snapshot(ann.svg, `${state.current.name.replace(/\.[^.]+$/, '')}-view.png`);
      status('Saved view as PNG', 'ok');
    } catch (e) { status(`Could not save the view: ${e.message}`, 'error'); }
  };
}

// ---------- URL hash: #slide=<name>&view=x,y,w,h (server examples only) ----------
function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const view = (p.get('view') || '').split(',').map(Number);
  return { slide: p.get('slide'), view: view.length === 4 && view.every(Number.isFinite) ? view : null };
}

const writeHash = debounce(() => {
  const s = state.current;
  if (!s || s.source !== 'server') { history.replaceState(null, '', location.pathname + location.search); return; }
  const v = currentViewRect();
  const hash = `slide=${encodeURIComponent(s.id.slice(4))}${v ? `&view=${v.map(Math.round).join(',')}` : ''}`;
  history.replaceState(null, '', `#${hash}`);
}, 300);

/** A link pasted into the address bar of an open tab only changes the hash. */
async function onHashChange() {
  const h = parseHash();
  if (!h.slide) return;
  if (!state.server.some(x => x.id === h.slide)) await loadServerList(); // slide may have been added since page load
  const s = state.server.find(x => x.id === h.slide);
  if (!s) { status(`Example "${h.slide}" was not found on the server`, 'error'); return; }
  if (state.current?.id === `srv:${s.id}` && h.view) {
    const [x, y, w, hh] = h.view;
    sv.vp.fitBounds(sv.vp.imageToViewportRectangle(x, y, w, hh));
  } else {
    openServer(s.id, { view: h.view });
  }
}

// ---------- layout, tabs, help, keyboard ----------
function bindChrome() {
  $$('.tabs [data-tab]').forEach(b => {
    b.onclick = () => {
      $$('.tabs [data-tab]').forEach(x => x.setAttribute('aria-selected', String(x === b)));
      $$('.tab-panel').forEach(p => { p.hidden = p.id !== `tab-${b.dataset.tab}`; });
    };
  });
  if (matchMedia('(max-width: 860px)').matches) document.body.classList.add('sidebar-hidden');
  $('#sidebar-btn').onclick = () => { document.body.classList.toggle('sidebar-hidden'); };
  const help = $('#help-dialog');
  $('#help-btn').onclick = () => help.showModal();
  $('#help-close').onclick = () => help.close();
  help.onclick = e => { if (e.target === help) help.close(); };
  $('#file-input').accept = LOCAL_ACCEPT;
  $('#file-input').onchange = e => { addLocalFiles(e.target.files); e.target.value = ''; };
  $('#empty-open').onclick = () => $('#file-input').click();
  $('#slide-select').onchange = e => openById(e.target.value);
  $('#props-filter').oninput = renderProps;
  addEventListener('hashchange', onHashChange);

  addEventListener('keydown', (e) => {
    if (isTyping(e) || $('#help-dialog').open) return;
    if (ann.handleKey(e)) { e.preventDefault(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = 120;
    switch (e.key) {
      case '+': case '=': sv.zoomBy(1.6); break;
      case '-': case '_': sv.zoomBy(1 / 1.6); break;
      case '0': sv.fit(); break;
      case 'ArrowLeft': sv.panByScreen(-step, 0); break;
      case 'ArrowRight': sv.panByScreen(step, 0); break;
      case 'ArrowUp': sv.panByScreen(0, -step); break;
      case 'ArrowDown': sv.panByScreen(0, step); break;
      case '?': help.showModal(); break;
      default: return;
    }
    e.preventDefault();
  });

  // Save pending annotation edits when the tab is hidden or closed.
  addEventListener('visibilitychange', () => { if (document.hidden) ann.save(); });
  addEventListener('pagehide', () => ann.save());
}

async function loadServerList() {
  try {
    const r = await fetch('/api/slides');
    state.server = r.ok ? await r.json() : [];
  } catch { state.server = []; }
  renderSlideSelect();
}

// ---------- start ----------
async function start() {
  try {
    for (const urls of LIBS) await loadScript(urls);
  } catch (e) {
    status('Could not load the viewer library. Check your internet connection and reload.', 'error', 0);
    throw e;
  }
  sv = new SlideViewer('osd');
  ann = new Annotator(sv);
  sv.viewer.addHandler('animation-finish', writeHash);
  bindChrome();
  bindDisplay();
  bindDragAndDrop();

  await loadServerList();
  const h = parseHash();
  const pick = state.server.find(s => s.id === h.slide) || state.server[0];
  if (pick) await openServer(pick.id, { view: pick.id === h.slide ? h.view : null });
  else $('#empty').hidden = false;
}

start();
