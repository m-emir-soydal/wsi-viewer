// OpenSeadragon viewer plus the controls drawn on top of it: zoom HUD, scale bar,
// cursor position and PNG snapshot of the current view.
import { $, el, fmtLength, download } from './util.js';

const dpr = () => window.devicePixelRatio || 1;
const MAGNIFICATIONS = [1.25, 2.5, 5, 10, 20, 40, 80];

export class SlideViewer {
  constructor(elementId) {
    this.slide = null;
    this.scale = null; // last scale bar: {lengthPx, label}
    this.viewer = OpenSeadragon({
      id: elementId,
      prefixUrl: '',
      drawer: 'canvas',
      showNavigationControl: false,
      showNavigator: true,
      navigatorPosition: 'BOTTOM_RIGHT',
      navigatorSizeRatio: 0.18,
      navigatorAutoFade: false,
      maxZoomPixelRatio: 4,
      visibilityRatio: 0.4,
      zoomPerScroll: 1.25,
      animationTime: 0.35,
      springStiffness: 8,
      blendTime: 0.1,
      imageLoaderLimit: 8,
      maxImageCacheCount: 600,
      timeout: 120000,
      preserveImageSizeOnResize: true,
      gestureSettingsMouse: { clickToZoom: false, dblClickToZoom: true },
    });
    // Keyboard shortcuts are handled by the app (OpenSeadragon's own use 'r'/'f' for rotate/flip).
    this.viewer.addHandler('canvas-key', e => { e.preventDefaultAction = true; });
    this.viewer.addHandler('update-viewport', () => this.updateHud());
    this.viewer.addHandler('resize', () => this.updateHud());

    this.bindZoomHud();
    this.bindCursor();
  }

  get vp() { return this.viewer.viewport; }
  hasImage() { return this.viewer.world.getItemCount() > 0; }

  /** Open a tile source; resolves on success, rejects with the viewer's error message. */
  open(tileSource) {
    return new Promise((ok, fail) => {
      const done = () => { this.viewer.removeHandler('open', onOpen); this.viewer.removeHandler('open-failed', onFail); };
      const onOpen = () => { done(); ok(); };
      const onFail = (e) => { done(); fail(new Error(e.message || 'The viewer could not open this slide.')); };
      this.viewer.addHandler('open', onOpen);
      this.viewer.addHandler('open-failed', onFail);
      this.viewer.open(tileSource);
    });
  }

  setSlide(slide) {
    this.slide = slide;
    this.renderPresets();
    this.updateHud();
  }

  // ---------- zoom: z = screen (CSS) pixels per image pixel ----------
  imageZoom(current = true) { return this.vp.viewportToImageZoom(this.vp.getZoom(current)); }

  zoomRange() {
    return [this.vp.viewportToImageZoom(this.vp.getMinZoom()), this.vp.viewportToImageZoom(this.vp.getMaxZoom())];
  }

  setImageZoom(z, immediately = false) {
    if (!this.hasImage()) return;
    const [lo, hi] = this.zoomRange();
    this.vp.zoomTo(this.vp.imageToViewportZoom(Math.min(hi, Math.max(lo, z))), null, immediately);
    this.vp.applyConstraints();
  }

  zoomBy(f) { if (this.hasImage()) this.setImageZoom(this.imageZoom(false) * f); }
  fit() { if (this.hasImage()) this.vp.goHome(); }
  panByScreen(dx, dy) {
    if (!this.hasImage()) return;
    this.vp.panBy(this.vp.deltaPointsFromPixels(new OpenSeadragon.Point(dx, dy)));
    this.vp.applyConstraints();
  }

  /** Magnification shown to the user. With a known objective, 1 image pixel = 1 device pixel equals the scan magnification. */
  magnificationText(z) {
    const eff = z * dpr(), M = this.slide?.objective;
    if (M) { const m = M * eff; return `${m.toFixed(m < 10 ? 1 : 0)}×`; }
    return `${(eff * 100).toFixed(eff < 0.1 ? 1 : 0)}%`;
  }

  bindZoomHud() {
    $('#zoom-in').onclick = () => this.zoomBy(1.6);
    $('#zoom-out').onclick = () => this.zoomBy(1 / 1.6);
    $('#zoom-slider').oninput = (e) => {
      if (!this.hasImage()) return;
      const [lo, hi] = this.zoomRange();
      this.setImageZoom(lo * Math.pow(hi / lo, e.target.value / 1000), true);
    };
    const input = $('#zoom-value');
    input.onfocus = () => input.select();
    input.onkeydown = (e) => {
      if (e.key === 'Escape') { input.blur(); return; }
      if (e.key !== 'Enter') return;
      const v = parseFloat(input.value.replace(',', '.'));
      if (v > 0) this.setImageZoom(this.slide?.objective ? v / this.slide.objective / dpr() : v / 100 / dpr());
      input.blur();
    };
    input.onblur = () => this.updateHud();
  }

  renderPresets() {
    const box = $('#zoom-presets');
    box.replaceChildren();
    if (!this.slide) return;
    const add = (label, title, fn) => box.append(el('button', { type: 'button', text: label, title, onclick: fn }));
    add('Fit', 'Fit the whole slide (0)', () => this.fit());
    add('1:1', 'One image pixel per screen pixel', () => this.setImageZoom(1 / dpr()));
    const M = this.slide.objective;
    if (M) {
      MAGNIFICATIONS.filter(m => m <= M * 2).forEach(m => add(`${m}×`, `${m}× magnification`, () => this.setImageZoom(m / M / dpr())));
    } else {
      [10, 25, 50, 100, 200].forEach(p => add(`${p}%`, `${p}% (100% = 1:1)`, () => this.setImageZoom(p / 100 / dpr())));
    }
  }

  updateHud() {
    if (!this.hasImage() || !this.slide) return;
    const z = this.imageZoom();
    const [lo, hi] = this.zoomRange();
    if (hi > lo) $('#zoom-slider').value = (1000 * Math.log(z / lo)) / Math.log(hi / lo);
    const input = $('#zoom-value');
    if (document.activeElement !== input) input.value = this.magnificationText(z);
    this.updateScaleBar(z);
  }

  // ---------- scale bar ----------
  updateScaleBar(z) {
    const bar = $('#scalebar');
    const mpp = this.slide?.mpp;
    const unitsPerPx = mpp ? mpp / z : 1 / z; // µm (or image px) per CSS pixel
    const raw = 120 * unitsPerPx;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const nice = [1, 2, 5, 10].map(k => k * p).filter(v => v <= raw).pop() || p;
    const lengthPx = nice / unitsPerPx;
    const label = mpp ? fmtLength(nice) : `${nice.toLocaleString()} px`;
    $('.bar', bar).style.width = `${lengthPx}px`;
    $('.label', bar).textContent = label;
    bar.hidden = false;
    this.scale = { lengthPx, label };
  }

  // ---------- cursor position ----------
  bindCursor() {
    const out = $('#cursor-pos');
    const c = this.viewer.container;
    c.addEventListener('pointermove', (e) => {
      if (!this.hasImage()) return;
      const r = c.getBoundingClientRect();
      const p = this.vp.viewerElementToImageCoordinates(new OpenSeadragon.Point(e.clientX - r.left, e.clientY - r.top));
      const inside = this.slide && p.x >= 0 && p.y >= 0 && p.x < this.slide.width && p.y < this.slide.height;
      out.textContent = `x ${Math.round(p.x).toLocaleString()}  y ${Math.round(p.y).toLocaleString()} px`;
      out.classList.toggle('outside', !inside);
    }, true);
    c.addEventListener('pointerleave', () => { out.textContent = ''; });
  }

  // ---------- display ----------
  setSmoothing(on) {
    try { this.viewer.drawer.setImageSmoothingEnabled(on); } catch { /* not supported by this drawer */ }
  }

  setFilter(css) {
    this.filter = css;
    this.viewer.drawer.canvas.style.filter = css;
  }

  setNavigator(on) {
    if (this.viewer.navigator) this.viewer.navigator.element.style.display = on ? '' : 'none';
  }

  /** Download the current view as PNG: image (with display adjustments), annotations and scale bar. */
  async snapshot(overlaySvg, filename) {
    const src = this.viewer.drawer.canvas;
    const out = document.createElement('canvas');
    out.width = src.width;
    out.height = src.height;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.filter = this.filter || 'none';
    ctx.drawImage(src, 0, 0);
    ctx.filter = 'none';
    const k = out.width / src.clientWidth;

    if (overlaySvg) {
      const clone = overlaySvg.cloneNode(true);
      clone.querySelectorAll('.handle, .draft').forEach(n => n.remove());
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('width', overlaySvg.clientWidth);
      clone.setAttribute('height', overlaySvg.clientHeight);
      const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        ctx.drawImage(img, 0, 0, out.width, out.height);
      } catch { /* annotations could not be rasterised: keep the image only */ }
      URL.revokeObjectURL(url);
    }

    if (this.scale) {
      const x = 16 * k, y = out.height - 18 * k, w = this.scale.lengthPx * k;
      ctx.lineWidth = 2 * k;
      ctx.strokeStyle = '#000';
      ctx.fillStyle = '#fff';
      ctx.fillRect(x, y - 4 * k, w, 4 * k);
      ctx.strokeRect(x, y - 4 * k, w, 4 * k);
      ctx.font = `${13 * k}px system-ui, sans-serif`;
      ctx.lineWidth = 3 * k;
      ctx.strokeText(this.scale.label, x, y - 9 * k);
      ctx.fillText(this.scale.label, x, y - 9 * k);
    }
    const blob = await new Promise(ok => out.toBlob(ok, 'image/png'));
    if (!blob) throw new Error('The browser could not create the image.');
    download(blob, filename);
  }
}
