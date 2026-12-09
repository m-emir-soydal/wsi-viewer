// Annotation and measurement layer.
//
// Geometry is stored in level-0 slide pixels (top-left origin), the same coordinate
// space OpenSlide and QuPath use. Shapes live in an SVG <g> that is transformed with
// the viewport, so panning and zooming only update one transform attribute.
// Everything is saved in this browser (IndexedDB) and can be exported as GeoJSON.
import { $, $$, el, svgEl, fmtArea, fmtLength, status, debounce, download, uid } from './util.js';
import { loadSlideData, saveSlideData, loadPref, savePref } from './store.js';

const DEFAULT_CLASSES = [
  { name: 'Tumor', color: '#e5484d' },
  { name: 'Normal tissue', color: '#30a46c' },
  { name: 'Artifact', color: '#f5a524' },
  { name: 'Other', color: '#8e4ec6' },
];
const PALETTE = ['#e5484d', '#30a46c', '#f5a524', '#8e4ec6', '#3e63dd', '#12a594', '#d6409f', '#ad7f58', '#0090ff', '#ffc53d'];
export const TOOLS = ['pan', 'select', 'point', 'rect', 'polygon', 'freehand', 'ruler'];
const TOOL_KEYS = { h: 'pan', v: 'select', '.': 'point', r: 'rect', p: 'polygon', f: 'freehand', l: 'ruler' };
const KIND_LABEL = { point: 'Point', rect: 'Rectangle', polygon: 'Polygon' };
const UNDO_LIMIT = 100;
const LIST_LIMIT = 1000;

// ---------- geometry helpers ----------
const round1 = v => Math.round(v * 10) / 10;
const roundGeom = g => g.map(([x, y]) => [round1(x), round1(y)]);
const normRect = ([ax, ay], [bx, by]) => [[Math.min(ax, bx), Math.min(ay, by)], [Math.max(ax, bx), Math.max(ay, by)]];
const ringOf = a => a.kind === 'rect'
  ? [[a.geom[0][0], a.geom[0][1]], [a.geom[1][0], a.geom[0][1]], [a.geom[1][0], a.geom[1][1]], [a.geom[0][0], a.geom[1][1]]]
  : a.geom;
const handlePoints = a => (a.kind === 'point' ? [] : ringOf(a));
const finitePt = p => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1]);

function shoelace(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % ring.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

/** Ramer–Douglas–Peucker simplification for freehand strokes. */
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    const [x1, y1] = pts[s], [x2, y2] = pts[e];
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    let maxD = 0, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const [x, y] = pts[i];
      const d = len > 1e-9 ? Math.abs(dy * x - dx * y + x2 * y1 - y2 * x1) / len : Math.hypot(x - x1, y - y1);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}

const hexToRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const rgbToHex = c => '#' + c.slice(0, 3).map(v => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('');

export class Annotator {
  constructor(slideViewer) {
    this.sv = slideViewer;
    this.viewer = slideViewer.viewer;
    this.slide = null;
    this.anns = [];
    this.rulers = [];
    this.classes = this.loadClasses();
    this.hidden = new Set();
    this.activeClass = this.classes.some(c => c.name === loadPref('activeClass')) ? loadPref('activeClass') : this.classes[0].name;
    this.opacity = loadPref('fillOpacity', 0.25);
    this.tool = 'pan';
    this.selected = null;
    this.draft = null;      // polygon / rect / freehand being drawn
    this.rulerDraft = null; // ruler being measured
    this.hover = null;      // cursor position while drawing a polygon
    this.drag = null;
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false;
    this.loading = false;
    this.scale = 1;
    this.offset = [0, 0];
    this.saveSoon = debounce(() => this.save(), 400);

    this.buildOverlay();
    this.bindPointer();
    this.bindPanel();
    this.renderAll();
  }

  // ---------- slide lifecycle ----------
  async setSlide(slide) {
    // Flush unsaved edits of the previous slide, then clear the overlay right away.
    if (this.slide && this.dirty) {
      const prev = this.slide, data = { name: prev.name, anns: this.anns, rulers: this.rulers };
      saveSlideData(prev.key, data).catch(e => status(`Could not save annotations: ${e.message}`, 'error'));
    }
    this.slide = slide;
    this.anns = [];
    this.rulers = [];
    this.undoStack = [];
    this.redoStack = [];
    this.selected = this.draft = this.rulerDraft = this.hover = this.drag = null;
    this.dirty = false;
    this.loading = true;
    this.renderAll();
    let data = null;
    try { data = slide ? await loadSlideData(slide.key) : null; } finally { if (this.slide === slide) this.loading = false; }
    if (this.slide !== slide) return 0; // another slide was opened meanwhile
    this.anns = (data?.anns || []).filter(a => a && a.id && KIND_LABEL[a.kind] && Array.isArray(a.geom) && a.geom.every(finitePt));
    this.rulers = (data?.rulers || []).filter(r => r && finitePt(r.a) && finitePt(r.b));
    this.anns.forEach(a => this.ensureClass(a.cls));
    this.updateTransform();
    this.renderAll();
    return this.anns.length;
  }

  async save() {
    if (!this.slide || !this.dirty || this.loading) return;
    this.dirty = false;
    try {
      await saveSlideData(this.slide.key, { name: this.slide.name, anns: this.anns, rulers: this.rulers });
    } catch (e) {
      status(`Could not save annotations in this browser: ${e.message}. Export them as GeoJSON.`, 'error');
    }
  }

  markDirty() { this.dirty = true; this.saveSoon(); }

  // ---------- classes ----------
  loadClasses() {
    const saved = loadPref('classes', null);
    const ok = Array.isArray(saved) && saved.length && saved.every(c => c && typeof c.name === 'string' && /^#[0-9a-f]{6}$/i.test(c.color));
    return ok ? saved : DEFAULT_CLASSES.map(c => ({ ...c }));
  }

  saveClasses() { savePref('classes', this.classes); }

  colorOf(name) { return this.classes.find(c => c.name === name)?.color || '#888888'; }

  nextColor() { return PALETTE.find(p => !this.classes.some(c => c.color === p)) || PALETTE[this.classes.length % PALETTE.length]; }

  ensureClass(name, color) {
    if (!name || this.classes.some(c => c.name === name)) return;
    this.classes.push({ name, color: color && /^#[0-9a-f]{6}$/i.test(color) ? color : this.nextColor() });
    this.saveClasses();
  }

  setActiveClass(name) {
    this.activeClass = name;
    savePref('activeClass', name);
    this.hidden.delete(name);
    this.renderClasses();
    this.renderAnnotations();
    this.renderUI();
  }

  // ---------- undo ----------
  snapshot() { return JSON.stringify(this.anns); }

  pushUndo(snap = this.snapshot()) {
    this.undoStack.push(snap);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() { this.restore(this.undoStack, this.redoStack, 'Undone'); }
  redo() { this.restore(this.redoStack, this.undoStack, 'Redone'); }

  restore(from, to, msg) {
    if (!from.length) { status(`Nothing to ${msg === 'Undone' ? 'undo' : 'redo'}`); return; }
    to.push(this.snapshot());
    this.anns = JSON.parse(from.pop());
    if (!this.anns.some(a => a.id === this.selected)) this.selected = null;
    this.changed();
    status(msg);
  }

  // ---------- editing ----------
  changed() {
    this.renderAll();
    this.markDirty();
  }

  add(kind, geom) {
    this.pushUndo();
    const a = { id: uid(), cls: this.activeClass, kind, geom: roundGeom(geom), note: '', created: new Date().toISOString() };
    this.hidden.delete(a.cls);
    this.anns.push(a);
    this.selected = a.id;
    this.changed();
  }

  selectedAnn() { return this.anns.find(a => a.id === this.selected) || null; }

  select(id, { zoom = false } = {}) {
    this.selected = id;
    const a = this.selectedAnn();
    if (a && zoom) this.zoomTo(a);
    this.renderAnnotations();
    this.renderUI();
    this.renderAnnList();
    this.renderCard();
    if (a) $(`#ann-list [data-id="${CSS.escape(a.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  deleteSelected() {
    if (!this.selected) return;
    this.pushUndo();
    this.anns = this.anns.filter(a => a.id !== this.selected);
    this.selected = null;
    this.changed();
  }

  finishPolygon() {
    const pts = this.draft?.type === 'polygon' ? this.draft.pts : [];
    this.draft = null;
    this.hover = null;
    if (pts.length >= 3) this.add('polygon', pts);
    else this.renderUI();
  }

  addPolygonVertex(p) {
    if (this.draft?.type !== 'polygon') this.draft = { type: 'polygon', pts: [] };
    const pts = this.draft.pts;
    const q = this.toScreen(p);
    if (pts.length >= 3) {
      const f = this.toScreen(pts[0]);
      if (Math.hypot(f[0] - q[0], f[1] - q[1]) < 10) { this.finishPolygon(); return; } // clicked the first vertex
    }
    if (pts.length) {
      const l = this.toScreen(pts[pts.length - 1]);
      if (Math.hypot(l[0] - q[0], l[1] - q[1]) < 3) return; // second click of a double-click
    }
    pts.push(p);
    this.renderUI();
  }

  moveVertex(a, i, [x, y]) {
    if (a.kind === 'rect') {
      if (i === 0 || i === 3) a.geom[0][0] = x; else a.geom[1][0] = x;
      if (i === 0 || i === 1) a.geom[0][1] = y; else a.geom[1][1] = y;
    } else {
      a.geom[i] = [x, y];
    }
  }

  zoomTo(a) {
    const xs = a.geom.map(p => p[0]), ys = a.geom.map(p => p[1]);
    let x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const pad = Math.max(150, (x1 - x0) * 0.3, (y1 - y0) * 0.3);
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
    const vp = this.viewer.viewport;
    vp.fitBounds(vp.imageToViewportRectangle(x0, y0, x1 - x0, y1 - y0));
  }

  setTool(t) {
    if (!TOOLS.includes(t)) return;
    this.tool = t;
    this.draft = null;
    this.hover = null;
    this.svg.dataset.tool = t;
    this.viewer.setMouseNavEnabled(t === 'pan');
    $$('#toolbar [data-tool]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tool === t)));
    this.renderUI();
  }

  // ---------- measurements ----------
  mpp() {
    const mx = this.slide?.mpp || null;
    return [mx, mx ? this.slide.mppY || mx : null];
  }

  measure(a) {
    if (a.kind === 'point') return null;
    const ring = ringOf(a), [mx, my] = this.mpp();
    let perimPx = 0, perimUm = 0;
    ring.forEach((p, i) => {
      const q = ring[(i + 1) % ring.length], dx = q[0] - p[0], dy = q[1] - p[1];
      perimPx += Math.hypot(dx, dy);
      if (mx) perimUm += Math.hypot(dx * mx, dy * my);
    });
    const areaPx = shoelace(ring);
    return { areaPx, areaUm: mx ? areaPx * mx * my : null, perimPx, perimUm: mx ? perimUm : null };
  }

  rulerLength(r) {
    const [mx, my] = this.mpp(), dx = r.b[0] - r.a[0], dy = r.b[1] - r.a[1];
    return fmtLength(mx ? Math.hypot(dx * mx, dy * my) : null, Math.hypot(dx, dy));
  }

  // ---------- overlay ----------
  buildOverlay() {
    this.svg = svgEl('svg', { class: 'overlay' });
    this.svg.dataset.tool = 'pan';
    this.annLayer = svgEl('g');
    this.uiLayer = svgEl('g');
    this.svg.append(this.annLayer, this.uiLayer);
    this.viewer.canvas.append(this.svg);
    this.viewer.addHandler('update-viewport', () => this.updateTransform());
    this.viewer.addHandler('resize', () => this.updateTransform());
  }

  toScreen([x, y]) { return [x * this.scale + this.offset[0], y * this.scale + this.offset[1]]; }

  toImage(e) {
    const r = this.viewer.canvas.getBoundingClientRect();
    const p = this.viewer.viewport.viewerElementToImageCoordinates(new OpenSeadragon.Point(e.clientX - r.left, e.clientY - r.top));
    return [p.x, p.y];
  }

  updateTransform() {
    if (!this.slide || !this.sv.hasImage()) return;
    const vp = this.viewer.viewport;
    const p0 = vp.imageToViewerElementCoordinates(new OpenSeadragon.Point(0, 0));
    const p1 = vp.imageToViewerElementCoordinates(new OpenSeadragon.Point(10000, 0));
    this.scale = (p1.x - p0.x) / 10000;
    this.offset = [p0.x, p0.y];
    this.annLayer.setAttribute('transform', `matrix(${this.scale} 0 0 ${this.scale} ${p0.x} ${p0.y})`);
    this.renderUI();
  }

  shapeEl(a) {
    const color = this.colorOf(a.cls), sel = a.id === this.selected;
    let e;
    if (a.kind === 'point') {
      // A zero-length path with round caps draws a dot of constant screen size.
      e = svgEl('path', { d: `M${a.geom[0][0]} ${a.geom[0][1]}h0`, stroke: sel ? '#ffffff' : color, 'stroke-width': sel ? 13 : 10, 'stroke-linecap': 'round', fill: 'none' });
    } else {
      e = a.kind === 'rect'
        ? svgEl('rect', { x: a.geom[0][0], y: a.geom[0][1], width: round1(a.geom[1][0] - a.geom[0][0]), height: round1(a.geom[1][1] - a.geom[0][1]) })
        : svgEl('polygon', { points: a.geom.map(p => p.join(',')).join(' ') });
      e.setAttribute('fill', color);
      e.setAttribute('fill-opacity', this.opacity);
      e.setAttribute('stroke', sel ? '#ffffff' : color);
      e.setAttribute('stroke-width', sel ? 3 : 2);
      e.setAttribute('stroke-linejoin', 'round');
    }
    e.setAttribute('vector-effect', 'non-scaling-stroke');
    e.setAttribute('class', 'ann');
    e.dataset.id = a.id;
    const title = svgEl('title');
    title.textContent = a.cls + (a.note ? ` — ${a.note}` : '');
    e.append(title);
    return e;
  }

  renderAnnotations() {
    const frag = document.createDocumentFragment();
    let selEl = null;
    for (const a of this.anns) {
      if (this.hidden.has(a.cls)) continue;
      const e = this.shapeEl(a);
      if (a.id === this.selected) selEl = e; else frag.append(e);
    }
    if (selEl) frag.append(selEl); // selected shape on top
    this.annLayer.replaceChildren(frag);
  }

  /** Re-render one shape in place (used while dragging vertices). */
  refreshShape(a) {
    const old = this.annLayer.querySelector(`[data-id="${CSS.escape(a.id)}"]`);
    if (old) old.replaceWith(this.shapeEl(a));
  }

  /** Screen-space layer: rulers, drafts and selection handles. Redrawn on every viewport change. */
  renderUI() {
    const ui = this.uiLayer;
    ui.replaceChildren();
    if (!this.slide) return;
    const S = p => this.toScreen(p);
    const color = this.colorOf(this.activeClass);

    for (const r of this.rulers) this.drawRuler(ui, r, false);
    if (this.rulerDraft) this.drawRuler(ui, this.rulerDraft, true);

    const d = this.draft;
    if (d?.type === 'polygon' && d.pts.length) {
      const pts = (this.hover ? [...d.pts, this.hover] : d.pts).map(S);
      ui.append(svgEl('polyline', { class: 'draft', points: pts.map(p => p.join(',')).join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-dasharray': '6 4' }));
      d.pts.map(S).forEach((p, i) => ui.append(svgEl('circle', {
        class: 'draft', cx: p[0], cy: p[1], r: i === 0 && d.pts.length >= 3 ? 6 : 3.5,
        fill: i === 0 && d.pts.length >= 3 ? '#ffffff' : color, stroke: color, 'stroke-width': 2,
      })));
    } else if (d?.type === 'rect') {
      const [a, b] = normRect(S(d.a), S(d.b));
      ui.append(svgEl('rect', { class: 'draft', x: a[0], y: a[1], width: b[0] - a[0], height: b[1] - a[1], fill: color, 'fill-opacity': this.opacity, stroke: color, 'stroke-width': 2, 'stroke-dasharray': '6 4' }));
    } else if (d?.type === 'freehand') {
      ui.append(svgEl('polyline', { class: 'draft', points: d.pts.map(S).map(p => p.join(',')).join(' '), fill: 'none', stroke: color, 'stroke-width': 2 }));
    }

    const a = this.selectedAnn();
    if (a && !this.hidden.has(a.cls)) {
      if (a.kind === 'point') {
        const [x, y] = S(a.geom[0]);
        ui.append(svgEl('circle', { class: 'handle', cx: x, cy: y, r: 11, fill: 'none', stroke: '#000000', 'stroke-width': 1.5 }));
      } else if (this.tool === 'select') {
        const hp = handlePoints(a);
        if (hp.length <= 400) hp.forEach((p, i) => {
          const [x, y] = S(p);
          const h = svgEl('circle', { class: 'handle vertex', cx: x, cy: y, r: 5, fill: '#ffffff', stroke: '#000000', 'stroke-width': 1.5 });
          h.dataset.h = i;
          ui.append(h);
        });
      }
    }
  }

  drawRuler(ui, r, active) {
    const [ax, ay] = this.toScreen(r.a), [bx, by] = this.toScreen(r.b);
    const cls = active ? 'draft' : 'ruler';
    ui.append(
      svgEl('line', { class: cls, x1: ax, y1: ay, x2: bx, y2: by, stroke: '#000000', 'stroke-opacity': 0.6, 'stroke-width': 4, 'stroke-linecap': 'round' }),
      svgEl('line', { class: cls, x1: ax, y1: ay, x2: bx, y2: by, stroke: '#ffd60a', 'stroke-width': 2, 'stroke-linecap': 'round' }),
      svgEl('circle', { class: cls, cx: ax, cy: ay, r: 3, fill: '#ffd60a' }),
      svgEl('circle', { class: cls, cx: bx, cy: by, r: 3, fill: '#ffd60a' }),
    );
    const t = svgEl('text', {
      class: cls, x: (ax + bx) / 2 + 8, y: (ay + by) / 2 - 8, fill: '#ffffff', stroke: '#000000', 'stroke-width': 3,
      'paint-order': 'stroke', 'font-size': 13, 'font-family': 'system-ui, sans-serif', 'font-weight': 600,
    });
    t.textContent = this.rulerLength(r);
    ui.append(t);
  }

  // ---------- pointer interaction ----------
  bindPointer() {
    const c = this.viewer.canvas;
    const opts = { capture: true };
    c.addEventListener('pointerdown', e => this.onDown(e), opts);
    c.addEventListener('pointermove', e => this.onMove(e), opts);
    c.addEventListener('pointerup', e => this.onUp(e), opts);
    c.addEventListener('pointercancel', () => this.cancelPointer(), opts);
    c.addEventListener('lostpointercapture', () => { if (this.drag || this.rulerDraft) this.cancelPointer(); });
    c.addEventListener('contextmenu', e => e.preventDefault(), opts);
    c.addEventListener('dblclick', e => {
      if (this.tool === 'polygon') { e.preventDefault(); e.stopPropagation(); this.finishPolygon(); }
    }, opts);
    // OpenSeadragon's mouse handling is off while a drawing tool is active, so zoom with the wheel here.
    c.addEventListener('wheel', e => {
      if (this.tool === 'pan' || !this.sv.hasImage()) return;
      e.preventDefault();
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      const f = Math.min(2, Math.max(0.5, Math.pow(1.25, -dy / 100)));
      const r = c.getBoundingClientRect(), vp = this.viewer.viewport;
      vp.zoomBy(f, vp.pointFromPixel(new OpenSeadragon.Point(e.clientX - r.left, e.clientY - r.top)));
      vp.applyConstraints();
    }, { capture: true, passive: false });
  }

  capture(e) { try { this.viewer.canvas.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ } }
  release(e) { try { if (this.viewer.canvas.hasPointerCapture(e.pointerId)) this.viewer.canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ } }

  onDown(e) {
    if (!this.slide || !this.sv.hasImage() || this.drag || this.rulerDraft) return;
    const p = this.toImage(e);
    const ruler = e.button === 2 || (e.button === 0 && this.tool === 'ruler');
    if (!ruler && (this.tool === 'pan' || (e.button !== 0 && e.button !== 1))) return;
    e.preventDefault();
    // Right-drag measures in every tool, so OpenSeadragon must not see this drag.
    this.viewer.setMouseNavEnabled(false);
    this.capture(e);
    if (ruler) {
      this.rulerDraft = { a: p, b: p, button: e.button };
      this.renderUI();
      return;
    }
    const d = this.drag = { x0: e.clientX, y0: e.clientY, lx: e.clientX, ly: e.clientY, p0: p, moved: false, mode: 'pan' };
    if (e.button === 1) return; // middle button always pans
    const t = e.target;
    switch (this.tool) {
      case 'select': {
        const sel = this.selectedAnn();
        if (t.dataset?.h !== undefined && sel) {
          Object.assign(d, { mode: 'vertex', index: +t.dataset.h, before: this.snapshot() });
        } else if (t.dataset?.id) {
          if (t.dataset.id !== this.selected) this.select(t.dataset.id);
          Object.assign(d, { mode: 'move', before: this.snapshot(), orig: this.selectedAnn().geom.map(q => [...q]) });
        }
        break;
      }
      case 'point': case 'polygon': d.mode = 'click'; break;
      case 'rect': d.mode = 'rect'; this.draft = { type: 'rect', a: p, b: p }; break;
      case 'freehand': d.mode = 'freehand'; this.draft = { type: 'freehand', pts: [p] }; break;
    }
  }

  onMove(e) {
    if (!this.slide || !this.sv.hasImage()) return;
    if (this.rulerDraft) {
      this.rulerDraft.b = this.toImage(e);
      this.renderUI();
      return;
    }
    const d = this.drag;
    if (!d) {
      if (this.tool === 'polygon' && this.draft?.pts.length) { this.hover = this.toImage(e); this.renderUI(); }
      return;
    }
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 4) d.moved = true;
    const p = this.toImage(e), sel = this.selectedAnn();
    switch (d.mode) {
      case 'pan': case 'click':
        if (d.moved) {
          const vp = this.viewer.viewport;
          vp.panBy(vp.deltaPointsFromPixels(new OpenSeadragon.Point(d.lx - e.clientX, d.ly - e.clientY)), true);
          vp.applyConstraints(true);
          d.lx = e.clientX; d.ly = e.clientY;
        }
        break;
      case 'vertex':
        if (sel) { this.moveVertex(sel, d.index, p); this.refreshShape(sel); this.renderUI(); }
        break;
      case 'move':
        if (sel && d.moved) {
          const dx = p[0] - d.p0[0], dy = p[1] - d.p0[1];
          sel.geom = d.orig.map(([x, y]) => [x + dx, y + dy]);
          this.refreshShape(sel);
          this.renderUI();
        }
        break;
      case 'rect': this.draft.b = p; this.renderUI(); break;
      case 'freehand': {
        const l = this.toScreen(this.draft.pts[this.draft.pts.length - 1]), q = this.toScreen(p);
        if (Math.hypot(l[0] - q[0], l[1] - q[1]) >= 2) { this.draft.pts.push(p); this.renderUI(); }
        break;
      }
    }
  }

  onUp(e) {
    if (this.rulerDraft) {
      if (e.button !== this.rulerDraft.button) return;
      const r = this.rulerDraft;
      this.rulerDraft = null;
      this.endPointer(e);
      const a = this.toScreen(r.a), b = this.toScreen(r.b);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 3) {
        this.rulers.push({ id: uid(), a: roundGeom([r.a])[0], b: roundGeom([r.b])[0] });
        this.markDirty();
        this.renderRulers();
        status(`Length: ${this.rulerLength(r)}`, 'ok');
      }
      this.renderUI();
      return;
    }
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.endPointer(e);
    const p = this.toImage(e), sel = this.selectedAnn();
    switch (d.mode) {
      case 'click':
        if (d.moved) break;
        if (this.tool === 'point') this.add('point', [p]);
        else if (this.tool === 'polygon') this.addPolygonVertex(p);
        break;
      case 'pan':
        if (!d.moved && this.tool === 'select' && e.button === 0) this.select(null);
        break;
      case 'vertex': case 'move':
        if (d.moved && sel) {
          if (sel.kind === 'rect') sel.geom = normRect(...sel.geom);
          sel.geom = roundGeom(sel.geom);
          this.pushUndo(d.before);
          this.changed();
        }
        break;
      case 'rect': {
        const a = this.toScreen(this.draft.a), b = this.toScreen(p), start = this.draft.a;
        this.draft = null;
        if (Math.abs(a[0] - b[0]) > 3 && Math.abs(a[1] - b[1]) > 3) this.add('rect', normRect(start, p));
        else this.renderUI();
        break;
      }
      case 'freehand': {
        const pts = simplify(this.draft.pts, 1.5 / this.scale);
        this.draft = null;
        if (pts.length >= 3 && shoelace(pts) * this.scale * this.scale > 16) this.add('polygon', pts);
        else this.renderUI();
        break;
      }
    }
  }

  endPointer(e) {
    this.release(e);
    // Re-enable OpenSeadragon after this event has finished dispatching.
    setTimeout(() => this.viewer.setMouseNavEnabled(this.tool === 'pan' && !this.drag && !this.rulerDraft), 0);
  }

  cancelPointer() {
    const d = this.drag;
    if (d && (d.mode === 'vertex' || d.mode === 'move')) { this.anns = JSON.parse(d.before); }
    if (d && (d.mode === 'rect' || d.mode === 'freehand')) this.draft = null;
    this.drag = null;
    this.rulerDraft = null;
    this.viewer.setMouseNavEnabled(this.tool === 'pan');
    this.renderAnnotations();
    this.renderUI();
  }

  /** Keyboard shortcuts. Returns true when the key was used. */
  handleKey(e) {
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    if (mod && k.toLowerCase() === 'z') { e.shiftKey ? this.redo() : this.undo(); return true; }
    if (mod && k.toLowerCase() === 'y') { this.redo(); return true; }
    if (mod || e.altKey) return false;
    if (k === 'Escape') {
      if (this.draft || this.rulerDraft) { this.draft = this.rulerDraft = this.hover = null; this.renderUI(); }
      else if (this.selected) this.select(null);
      else this.setTool('pan');
      return true;
    }
    if (k === 'Enter' && this.draft?.type === 'polygon') { this.finishPolygon(); return true; }
    if (k === 'Backspace' && this.draft?.type === 'polygon') { this.draft.pts.pop(); this.renderUI(); return true; }
    if ((k === 'Delete' || k === 'Backspace') && this.selected) { this.deleteSelected(); return true; }
    const tool = TOOL_KEYS[k.toLowerCase()];
    if (tool) { this.setTool(tool); return true; }
    return false;
  }

  // ---------- side panel ----------
  bindPanel() {
    $$('#toolbar [data-tool]').forEach(b => { b.onclick = () => this.setTool(b.dataset.tool); });
    const op = $('#fill-opacity');
    op.value = this.opacity;
    op.oninput = () => { this.opacity = +op.value; savePref('fillOpacity', this.opacity); this.renderAnnotations(); };
    $('#class-form').onsubmit = (e) => {
      e.preventDefault();
      const input = $('#class-name'), name = input.value.trim().slice(0, 40);
      if (!name) return;
      if (this.classes.some(c => c.name.toLowerCase() === name.toLowerCase())) { status('That class already exists', 'error'); return; }
      this.classes.push({ name, color: this.nextColor() });
      this.saveClasses();
      input.value = '';
      this.setActiveClass(name);
    };
    $('#ann-export').onclick = () => this.exportGeoJSON();
    $('#ann-import').onclick = () => $('#geojson-input').click();
    $('#geojson-input').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await this.importGeoJSON(f); };
    $('#ann-clear').onclick = () => {
      if (!this.anns.length) return;
      if (!confirm(`Delete all ${this.anns.length} annotations on this slide? You can undo with Ctrl/Cmd+Z.`)) return;
      this.pushUndo();
      this.anns = [];
      this.selected = null;
      this.changed();
    };
    $('#ruler-clear').onclick = () => { this.rulers = []; this.markDirty(); this.renderRulers(); this.renderUI(); };

    $('#card-class').onchange = (e) => {
      const a = this.selectedAnn();
      if (!a) return;
      this.pushUndo();
      a.cls = e.target.value;
      this.changed();
    };
    const note = $('#card-note');
    note.onfocus = () => { if (this.selectedAnn()) this.pushUndo(); };
    note.oninput = () => {
      const a = this.selectedAnn();
      if (!a) return;
      a.note = note.value.slice(0, 1000);
      this.renderAnnList();
      this.markDirty();
    };
    note.onblur = () => this.renderAnnotations(); // refresh tooltips
    $('#card-zoom').onclick = () => { const a = this.selectedAnn(); if (a) this.zoomTo(a); };
    $('#card-delete').onclick = () => this.deleteSelected();
  }

  renderAll() {
    this.renderAnnotations();
    this.renderUI();
    this.renderClasses();
    this.renderAnnList();
    this.renderCard();
    this.renderRulers();
  }

  renderClasses() {
    const stats = {};
    for (const a of this.anns) {
      const s = stats[a.cls] ||= { n: 0, um: 0, px: 0 };
      s.n++;
      const m = this.measure(a);
      if (m) { s.px += m.areaPx; s.um += m.areaUm || 0; }
    }
    const hasMpp = !!this.slide?.mpp;
    const list = $('#class-list');
    list.replaceChildren(...this.classes.map(c => {
      const s = stats[c.name] || { n: 0, um: 0, px: 0 };
      const active = c.name === this.activeClass;
      const color = el('input', { type: 'color', value: c.color, title: 'Change color', 'aria-label': `Color of ${c.name}` });
      color.oninput = () => { c.color = color.value; this.saveClasses(); this.renderAnnotations(); this.renderAnnList(); };
      const name = el('button', { type: 'button', class: 'class-name', text: c.name, title: 'Draw with this class (double-click to rename)', 'aria-pressed': String(active) });
      name.onclick = () => this.setActiveClass(c.name);
      name.ondblclick = () => this.renameClass(c);
      const vis = el('input', { type: 'checkbox', title: 'Show or hide', 'aria-label': `Show ${c.name}`, checked: !this.hidden.has(c.name) });
      vis.onchange = () => { vis.checked ? this.hidden.delete(c.name) : this.hidden.add(c.name); this.renderAnnotations(); this.renderUI(); };
      const del = el('button', { type: 'button', class: 'icon-btn', text: '×', title: 'Delete class', 'aria-label': `Delete ${c.name}` });
      del.onclick = () => this.deleteClass(c, s.n);
      const area = s.px ? fmtArea(hasMpp ? s.um : null, s.px) : '';
      return el('li', { class: active ? 'active' : '' }, vis, color, name,
        el('span', { class: 'class-stats', text: s.n ? `${s.n}${area ? ' · ' + area : ''}` : '' }), del);
    }));
  }

  renameClass(c) {
    const name = prompt('Rename class (applies to annotations on this slide):', c.name)?.trim().slice(0, 40);
    if (!name || name === c.name) return;
    if (this.classes.some(x => x.name === name)) { status('That class already exists', 'error'); return; }
    if (this.anns.some(a => a.cls === c.name)) this.pushUndo();
    this.anns.forEach(a => { if (a.cls === c.name) a.cls = name; });
    if (this.activeClass === c.name) { this.activeClass = name; savePref('activeClass', name); }
    if (this.hidden.delete(c.name)) this.hidden.add(name);
    c.name = name;
    this.saveClasses();
    this.changed();
  }

  deleteClass(c, used) {
    if (used) { status(`"${c.name}" is used by ${used} annotation(s) on this slide. Reassign or delete them first.`, 'error'); return; }
    if (this.classes.length === 1) { status('Keep at least one class', 'error'); return; }
    this.classes = this.classes.filter(x => x !== c);
    if (this.activeClass === c.name) this.activeClass = this.classes[0].name;
    this.saveClasses();
    this.renderClasses();
  }

  renderAnnList() {
    const list = $('#ann-list');
    $('#ann-count').textContent = this.anns.length ? `(${this.anns.length})` : '';
    const hasMpp = !!this.slide?.mpp;
    const rows = this.anns.slice(-LIST_LIMIT).reverse().map(a => {
      const m = this.measure(a);
      const li = el('li', { class: a.id === this.selected ? 'selected' : '', dataset: { id: a.id }, title: 'Select and zoom to' },
        el('span', { class: 'dot', style: `background:${this.colorOf(a.cls)}` }),
        el('span', { class: 'ann-main', text: `${a.cls} · ${KIND_LABEL[a.kind]}` }),
        el('span', { class: 'ann-meta', text: m ? fmtArea(hasMpp ? m.areaUm : null, m.areaPx) : '' }),
        a.note ? el('span', { class: 'ann-note', text: a.note }) : null);
      li.onclick = () => this.select(a.id, { zoom: true });
      return li;
    });
    if (this.anns.length > LIST_LIMIT) rows.push(el('li', { class: 'muted', text: `… ${this.anns.length - LIST_LIMIT} older annotations not listed` }));
    if (!rows.length) rows.push(el('li', { class: 'muted empty-row', text: this.slide ? 'No annotations yet. Pick a tool on the left of the image.' : 'Open a slide to annotate.' }));
    list.replaceChildren(...rows);
  }

  renderCard() {
    const a = this.selectedAnn(), card = $('#selected-card');
    card.hidden = !a;
    if (!a) return;
    const m = this.measure(a), hasMpp = !!this.slide?.mpp;
    $('#card-title').textContent = KIND_LABEL[a.kind];
    const facts = [];
    if (m) {
      facts.push(['Area', fmtArea(hasMpp ? m.areaUm : null, m.areaPx)], ['Perimeter', fmtLength(hasMpp ? m.perimUm : null, m.perimPx)]);
      if (a.kind === 'rect') {
        const [mx, my] = this.mpp(), w = a.geom[1][0] - a.geom[0][0], h = a.geom[1][1] - a.geom[0][1];
        facts.push(['Size', `${fmtLength(mx ? w * mx : null, w)} × ${fmtLength(my ? h * my : null, h)}`]);
      }
    } else {
      facts.push(['Position', `${Math.round(a.geom[0][0]).toLocaleString()}, ${Math.round(a.geom[0][1]).toLocaleString()} px`]);
    }
    $('#card-facts').replaceChildren(...facts.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
    const sel = $('#card-class');
    sel.replaceChildren(...this.classes.map(c => el('option', { value: c.name, text: c.name, selected: c.name === a.cls })));
    const note = $('#card-note');
    if (document.activeElement !== note) note.value = a.note || '';
  }

  renderRulers() {
    const list = $('#ruler-list');
    list.replaceChildren(...this.rulers.map((r, i) => {
      const del = el('button', { type: 'button', class: 'icon-btn', text: '×', title: 'Remove', 'aria-label': 'Remove measurement' });
      del.onclick = () => { this.rulers.splice(i, 1); this.markDirty(); this.renderRulers(); this.renderUI(); };
      return el('li', {}, el('span', { text: this.rulerLength(r) }), del);
    }));
    $('#ruler-empty').hidden = this.rulers.length > 0;
  }

  // ---------- GeoJSON ----------
  exportGeoJSON() {
    if (!this.slide) return;
    if (!this.anns.length) { status('No annotations to export'); return; }
    const fc = {
      type: 'FeatureCollection',
      // Foreign member describing the coordinate space; QuPath and most GIS tools ignore it.
      slide: { name: this.slide.name, width: this.slide.width, height: this.slide.height, mpp: this.slide.mpp, coordinates: 'level-0 pixels, origin top-left' },
      features: this.anns.map(a => {
        const ring = ringOf(a);
        return {
          type: 'Feature',
          id: a.id,
          geometry: a.kind === 'point'
            ? { type: 'Point', coordinates: a.geom[0] }
            : { type: 'Polygon', coordinates: [[...ring, ring[0]]] },
          properties: {
            objectType: 'annotation', // QuPath-compatible
            name: a.note || undefined,
            classification: { name: a.cls, color: hexToRgb(this.colorOf(a.cls)) },
            kind: a.kind,
            note: a.note || '',
            created: a.created,
          },
        };
      }),
    };
    const base = this.slide.name.replace(/\.[^.]+$/, '');
    download(new Blob([JSON.stringify(fc, null, 1)], { type: 'application/geo+json' }), `${base}.annotations.geojson`);
    status(`Exported ${this.anns.length} annotations`, 'ok');
  }

  async importGeoJSON(file) {
    if (!this.slide) { status('Open a slide before importing annotations', 'error'); return; }
    let json;
    try { json = JSON.parse(await file.text()); } catch { status(`${file.name} is not valid JSON`, 'error'); return; }
    const features = Array.isArray(json) ? json : json?.type === 'FeatureCollection' ? json.features : json?.type === 'Feature' ? [json] : [];
    const added = [];
    let skipped = 0;
    for (const f of features || []) {
      const g = f?.geometry, props = f?.properties || {};
      const cl = props.classification;
      const cls = String((typeof cl === 'string' ? cl : cl?.name) ?? props.class ?? props.cls ?? this.activeClass).slice(0, 40) || this.activeClass;
      const color = Array.isArray(cl?.color) ? rgbToHex(cl.color) : typeof cl?.color === 'string' ? cl.color : undefined;
      const note = String(props.note ?? props.name ?? '').slice(0, 1000);
      const make = (kind, geom) => {
        if (!geom.every(finitePt)) { skipped++; return; }
        this.ensureClass(cls, color);
        added.push({ id: uid(), cls, kind, geom: roundGeom(geom.map(p => [+p[0], +p[1]])), note, created: props.created || new Date().toISOString() });
      };
      const polygon = (rings) => {
        const ring = rings?.[0];
        if (!Array.isArray(ring) || ring.length < 3) { skipped++; return; }
        const pts = ring.length > 3 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
        if (props.kind === 'rect' && pts.length === 4) {
          const xs = pts.map(p => +p[0]), ys = pts.map(p => +p[1]);
          make('rect', [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]]);
        } else if (pts.length >= 3) make('polygon', pts);
        else skipped++;
      };
      switch (g?.type) {
        case 'Point': make('point', [g.coordinates]); break;
        case 'MultiPoint': (g.coordinates || []).forEach(p => make('point', [p])); break;
        case 'Polygon': polygon(g.coordinates); break;
        case 'MultiPolygon': (g.coordinates || []).forEach(polygon); break;
        default: skipped++;
      }
    }
    if (!added.length) { status(`No usable annotations in ${file.name}${skipped ? ` (${skipped} skipped)` : ''}`, 'error'); return; }
    this.pushUndo();
    this.anns.push(...added);
    this.changed();
    status(`Imported ${added.length} annotations${skipped ? `, skipped ${skipped} unsupported` : ''}`, 'ok');
  }
}
