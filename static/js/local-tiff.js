// Opens slides from the user's computer entirely inside the browser.
//
// TIFF-based slides (Aperio SVS, generic pyramidal TIFF, OME-TIFF) are read with geotiff.js
// through the GeoTIFFTileSource plugin for OpenSeadragon. The browser reads only the byte
// ranges it needs from the local File (File.slice). Nothing is uploaded to any server.

/** File extensions offered in the "Open file" dialog. */
export const LOCAL_ACCEPT = '.svs,.tif,.tiff,.btf,.tf8,.scn,.bif,.jpg,.jpeg,.png';

// Formats OpenSlide can read on the server, but a browser can't decode.
const SERVER_ONLY = {
  '.ndpi': 'Hamamatsu NDPI', '.vms': 'Hamamatsu VMS', '.vmu': 'Hamamatsu VMU', '.mrxs': '3DHISTECH MRXS',
  '.czi': 'Zeiss CZI', '.svslide': 'Sakura SVSlide', '.isyntax': 'Philips iSyntax', '.dcm': 'DICOM',
};

const COMPRESSION = {
  1: 'None', 5: 'LZW', 6: 'JPEG (old-style)', 7: 'JPEG', 8: 'Deflate', 32773: 'PackBits', 32946: 'Deflate',
  33003: 'JPEG 2000 (Aperio YCbCr)', 33005: 'JPEG 2000 (Aperio RGB)', 34712: 'JPEG 2000', 34887: 'LERC',
  50000: 'Zstandard', 50001: 'WebP',
};
const JPEG2000 = new Set([33003, 33005, 34712]);

class LocalFileError extends Error {}

function ext(name) {
  const m = /\.[^.]+$/.exec(name.toLowerCase());
  return m ? m[0] : '';
}

async function sniff(file) {
  const b = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (b[0] === 0x49 && b[1] === 0x49 && (b[2] === 42 || b[2] === 43) && b[3] === 0) return 'tiff';
  if (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && (b[3] === 42 || b[3] === 43)) return 'tiff';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  return null;
}

/**
 * Open a local file. Returns {tileSource, info, associated}, where
 *   tileSource  goes to viewer.open()
 *   info        slide metadata (dimensions, pixel size, properties ...)
 *   associated  [{name, render(): Promise<HTMLCanvasElement>}] label / macro images
 */
export async function openLocalFile(file) {
  const e = ext(file.name);
  if (SERVER_ONLY[e]) {
    throw new LocalFileError(`${SERVER_ONLY[e]} (${e}) files can't be decoded in a browser. ` +
      'Run the viewer on your own computer and put the file in its slides/ folder to view it with OpenSlide.');
  }
  const kind = await sniff(file);
  if (kind === 'jpeg' || kind === 'png') return openPlainImage(file);
  if (kind !== 'tiff') throw new LocalFileError(`${file.name} is not a TIFF-based slide or an image this viewer can read.`);
  if (!window.OpenSeadragon?.GeoTIFFTileSource) throw new LocalFileError('The in-browser TIFF reader did not load. Check your internet connection and reload.');

  let sources;
  try {
    sources = await OpenSeadragon.GeoTIFFTileSource.getAllTileSources(file, { logLatency: false });
  } catch (err) {
    throw new LocalFileError(`Could not read ${file.name} as a tiled TIFF: ${err.message || err}`);
  }
  if (!sources?.length) throw new LocalFileError(`No image found in ${file.name}.`);

  // The largest image group is the slide; smaller groups are label / macro / overview images.
  sources = [...sources].sort((a, b) => b.width * b.height - a.width * a.height);
  const main = sources[0];
  const levels = main.GeoTIFFImages || [];
  const base = levels[0];
  const fd = base?.fileDirectory || {};
  const compression = Array.isArray(fd.Compression) ? fd.Compression[0] : fd.Compression;
  if (JPEG2000.has(compression)) {
    throw new LocalFileError('This slide is compressed with JPEG 2000, which browsers cannot decode. ' +
      'Run the viewer on your own computer and put the file in its slides/ folder to view it with OpenSlide.');
  }

  const meta = parseMetadata(fd);
  const W = main.width, H = main.height;
  const info = {
    name: file.name, size: file.size, width: W, height: H,
    mpp: meta.mpp, mppY: meta.mppY ?? meta.mpp, objective: meta.objective,
    vendor: meta.vendor || 'tiff',
    levels: levels.map(im => ({ width: im.getWidth(), height: im.getHeight(), downsample: +(W / im.getWidth()).toFixed(3) })),
    properties: {
      'tiff.Compression': COMPRESSION[compression] || String(compression ?? '—'),
      'tiff.TileSize': fd.TileWidth ? `${fd.TileWidth} × ${fd.TileLength}` : 'not tiled (stripped)',
      'tiff.SamplesPerPixel': String(fd.SamplesPerPixel ?? '—'),
      'tiff.BitsPerSample': String(Array.isArray(fd.BitsPerSample) || ArrayBuffer.isView(fd.BitsPerSample) ? [...fd.BitsPerSample].join(',') : fd.BitsPerSample ?? '—'),
      'tiff.Photometric': String(fd.PhotometricInterpretation ?? '—'),
      ...meta.properties,
    },
  };
  if (!fd.TileWidth && W * H > 64e6) {
    info.warning = 'This TIFF is not tiled, so the browser must decode very large strips. It may be slow or fail.';
  }

  const associated = sources.slice(1).map((ts, i) => {
    const im = ts.GeoTIFFImages?.[0];
    const desc = String(im?.fileDirectory?.ImageDescription || '');
    const name = /\blabel\b/i.test(desc) ? 'label' : /\bmacro\b/i.test(desc) ? 'macro' : `image ${i + 2}`;
    return { name, width: ts.width, height: ts.height, render: () => renderImage(im) };
  });
  return { tileSource: main, info, associated };
}

/** Decode a small TIFF page (label, macro) to a canvas. */
async function renderImage(im) {
  const w = im.getWidth(), h = im.getHeight();
  if (w * h > 16e6) throw new Error('image too large to preview');
  const rgb = await im.readRGB({ interleave: true });
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, j = 0; i < w * h; i++, j += 3) {
    rgba[i * 4] = rgb[j]; rgba[i * 4 + 1] = rgb[j + 1]; rgba[i * 4 + 2] = rgb[j + 2]; rgba[i * 4 + 3] = 255;
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
  return c;
}

async function openPlainImage(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try { await img.decode(); } catch { URL.revokeObjectURL(url); throw new LocalFileError(`Could not decode ${file.name}.`); }
  return {
    tileSource: { type: 'image', url, buildPyramid: true },
    info: {
      name: file.name, size: file.size, width: img.naturalWidth, height: img.naturalHeight,
      mpp: null, mppY: null, objective: null, vendor: file.type || 'image',
      levels: [{ width: img.naturalWidth, height: img.naturalHeight, downsample: 1 }],
      properties: {},
    },
    associated: [],
    dispose: () => URL.revokeObjectURL(url),
  };
}

function rational(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return v;
  if ((Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= 2 && v[1]) return v[0] / v[1];
  if ((Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 1) return v[0];
  return null;
}

const UM_PER = { 'µm': 1, 'um': 1, 'μm': 1, 'nm': 1e-3, 'mm': 1e3, 'cm': 1e4, 'm': 1e6 };

/** Pixel size (µm), magnification and vendor properties from the main TIFF page. */
function parseMetadata(fd) {
  const desc = typeof fd.ImageDescription === 'string' ? fd.ImageDescription.replace(/\0+$/, '') : '';
  const out = { mpp: null, mppY: null, objective: null, vendor: null, properties: {} };

  if (/^Aperio/.test(desc)) {
    // "Aperio Image Library v10 ... |AppMag = 20|MPP = 0.4990|..."
    out.vendor = 'aperio';
    const [header, ...fields] = desc.split('|');
    out.properties['aperio.Header'] = header.trim();
    for (const f of fields) {
      const i = f.indexOf('=');
      if (i > 0) out.properties[`aperio.${f.slice(0, i).trim()}`] = f.slice(i + 1).trim();
    }
    out.mpp = parseFloat(out.properties['aperio.MPP']) || null;
    out.objective = parseFloat(out.properties['aperio.AppMag']) || null;
  } else if (/<OME[\s>]/.test(desc)) {
    out.vendor = 'ome-tiff';
    try {
      const doc = new DOMParser().parseFromString(desc, 'application/xml');
      const px = doc.getElementsByTagNameNS('*', 'Pixels')[0];
      if (px) {
        const size = (attr) => {
          const v = parseFloat(px.getAttribute(`PhysicalSize${attr}`));
          const k = UM_PER[px.getAttribute(`PhysicalSize${attr}Unit`) || 'µm'];
          return v > 0 && k ? v * k : null;
        };
        out.mpp = size('X');
        out.mppY = size('Y');
        out.properties['ome.SizeX'] = px.getAttribute('SizeX');
        out.properties['ome.SizeY'] = px.getAttribute('SizeY');
        out.properties['ome.Type'] = px.getAttribute('Type');
      }
      const obj = doc.getElementsByTagNameNS('*', 'Objective')[0];
      out.objective = parseFloat(obj?.getAttribute('NominalMagnification')) || null;
    } catch { /* malformed XML: keep defaults */ }
  } else {
    // Generic TIFF: trust the resolution tags only when they look like a microscope pixel size.
    const xr = rational(fd.XResolution), yr = rational(fd.YResolution), unit = fd.ResolutionUnit;
    const toUm = (r) => (r && (unit === 2 || unit === 3) ? (unit === 3 ? 1e4 : 25400) / r : null);
    const mx = toUm(xr), my = toUm(yr);
    if (mx && mx > 0.01 && mx < 50) { out.mpp = mx; out.mppY = my && my > 0.01 && my < 50 ? my : mx; }
    if (desc) out.properties['tiff.ImageDescription'] = desc.slice(0, 2000);
  }
  if (fd.Make) out.properties['tiff.Make'] = String(fd.Make);
  if (fd.Model) out.properties['tiff.Model'] = String(fd.Model);
  if (fd.Software) out.properties['tiff.Software'] = String(fd.Software);
  return out;
}
