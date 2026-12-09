"""WSI Viewer: a read-only OpenSlide Deep Zoom tile server.

The server only shows the whole-slide images that are in SLIDES_DIR (the
bundled examples). It has no upload endpoint, no accounts and no database.
Files that users open from their own computer are decoded in the browser and
never reach this server.

Environment variables:
  SLIDES_DIR   folder with the example slides   (default: ./slides)
  HOST, PORT   address to listen on             (default: 127.0.0.1:5000)
"""
import io
import os
import threading
from collections import OrderedDict
from functools import lru_cache

import openslide
from flask import Flask, Response, abort, jsonify, request, send_from_directory
from openslide.deepzoom import DeepZoomGenerator

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, "static")
SLIDES_DIR = os.path.abspath(os.environ.get("SLIDES_DIR", os.path.join(BASE, "slides")))

TILE_SIZE, OVERLAP = 254, 1
MAX_OPEN_SLIDES = 8
# File types that OpenSlide can read. A file must also pass OpenSlide.detect_format().
SLIDE_EXTS = {".svs", ".tif", ".tiff", ".ndpi", ".vms", ".vmu", ".scn", ".mrxs",
              ".svslide", ".bif", ".czi"}

app = Flask(__name__, static_folder=STATIC, static_url_path="/static")
_lock = threading.Lock()
_open = OrderedDict()  # slide id -> (OpenSlide, DeepZoomGenerator, file mtime)
_cache = openslide.OpenSlideCache(256 * 1024 * 1024)  # decoded-region cache shared by all slides


# ---------- slide discovery ----------
@lru_cache(maxsize=256)
def _format(path, mtime, size):
    """OpenSlide vendor name for a file, or None if OpenSlide can't read it (cached per file version)."""
    try:
        return openslide.OpenSlide.detect_format(path)
    except Exception:
        return None


def available_slides():
    """Map slide id (the file name) -> (path, vendor) for every readable slide in SLIDES_DIR."""
    out = {}
    if not os.path.isdir(SLIDES_DIR):
        return out
    for name in sorted(os.listdir(SLIDES_DIR), key=str.lower):
        path = os.path.join(SLIDES_DIR, name)
        if not os.path.isfile(path) or os.path.splitext(name)[1].lower() not in SLIDE_EXTS:
            continue
        st = os.stat(path)
        vendor = _format(path, st.st_mtime, st.st_size)
        if vendor:
            out[name] = (path, vendor)
    return out


def slide_path(sid):
    """Path for a slide id. Only names listed in SLIDES_DIR are accepted (no path traversal)."""
    entry = available_slides().get(sid)
    if not entry:
        abort(404)
    return entry[0]


def get_slide(sid):
    """Open slide + Deep Zoom generator, kept in a small LRU and reopened if the file changes."""
    path = slide_path(sid)
    mtime = os.path.getmtime(path)
    with _lock:
        item = _open.get(sid)
        if item and item[2] == mtime:
            _open.move_to_end(sid)
            return item[0], item[1]
    slide = openslide.OpenSlide(path)
    slide.set_cache(_cache)
    dz = DeepZoomGenerator(slide, tile_size=TILE_SIZE, overlap=OVERLAP, limit_bounds=False)
    with _lock:
        _open[sid] = (slide, dz, mtime)
        while len(_open) > MAX_OPEN_SLIDES:
            _open.popitem(last=False)  # dropped slides are closed when garbage-collected
    return slide, dz


def _num(props, key):
    try:
        return float(props[key])
    except (KeyError, ValueError):
        return None


# ---------- pages ----------
@app.get("/")
def index():
    return send_from_directory(STATIC, "index.html")


@app.get("/favicon.ico")
def favicon():
    return "", 204


# ---------- API ----------
@app.get("/api/slides")
def list_slides():
    return jsonify([{"id": sid, "name": sid, "size": os.path.getsize(path), "vendor": vendor}
                    for sid, (path, vendor) in available_slides().items()])


@app.get("/api/slides/<sid>")
def slide_info(sid):
    slide, dz = get_slide(sid)
    p = slide.properties
    return jsonify(
        id=sid, name=sid, size=os.path.getsize(slide_path(sid)),
        width=slide.dimensions[0], height=slide.dimensions[1],
        tile_size=TILE_SIZE, overlap=OVERLAP, dz_levels=dz.level_count,
        mpp_x=_num(p, openslide.PROPERTY_NAME_MPP_X), mpp_y=_num(p, openslide.PROPERTY_NAME_MPP_Y),
        objective=_num(p, openslide.PROPERTY_NAME_OBJECTIVE_POWER),
        vendor=p.get(openslide.PROPERTY_NAME_VENDOR),
        levels=[{"width": w, "height": h, "downsample": round(d, 3)}
                for (w, h), d in zip(slide.level_dimensions, slide.level_downsamples)],
        associated=sorted(slide.associated_images.keys()),
        properties={k: str(v)[:2000] for k, v in sorted(p.items())},
    )


@lru_cache(maxsize=2048)
def _tile_bytes(sid, mtime, level, col, row, fmt):
    _, dz = get_slide(sid)
    tile = dz.get_tile(level, (col, row)).convert("RGB")
    buf = io.BytesIO()
    if fmt == "png":
        tile.save(buf, "PNG", compress_level=1)
    else:
        tile.save(buf, "JPEG", quality=90)
    return buf.getvalue()


@app.get("/api/slides/<sid>/tiles/<int:level>/<int:col>_<int:row>.<fmt>")
def tile(sid, level, col, row, fmt):
    if fmt not in ("jpeg", "png"):
        abort(404)
    mtime = os.path.getmtime(slide_path(sid))
    try:
        data = _tile_bytes(sid, mtime, level, col, row, fmt)
    except ValueError:  # level or address out of range
        abort(404)
    r = Response(data, mimetype="image/png" if fmt == "png" else "image/jpeg")
    r.headers["Cache-Control"] = "public, max-age=86400"
    return r


@app.get("/api/slides/<sid>/associated/<name>")
def associated(sid, name):
    slide, _ = get_slide(sid)
    if name not in slide.associated_images:
        abort(404)
    img, buf = slide.associated_images[name].convert("RGB"), io.BytesIO()
    if name == "label":  # labels hold text and barcodes: keep them lossless
        img.save(buf, "PNG")
        mime = "image/png"
    else:
        img.save(buf, "JPEG", quality=90)
        mime = "image/jpeg"
    r = Response(buf.getvalue(), mimetype=mime)
    r.headers["Cache-Control"] = "public, max-age=3600"
    return r


# ---------- errors and headers ----------
@app.errorhandler(404)
def not_found(_):
    if request.path.startswith("/api/"):
        return jsonify(error="Not found"), 404
    return "Not found", 404


@app.errorhandler(openslide.OpenSlideError)
def slide_error(e):
    return jsonify(error=f"OpenSlide could not read this slide: {e}"), 500


@app.after_request
def headers(r):
    r.headers["X-Content-Type-Options"] = "nosniff"
    r.headers["X-Frame-Options"] = "SAMEORIGIN"
    r.headers["Referrer-Policy"] = "same-origin"
    r.headers.setdefault("Cache-Control", "no-cache")
    return r


if __name__ == "__main__":
    host, port = os.environ.get("HOST", "127.0.0.1"), int(os.environ.get("PORT", 5000))
    found = available_slides()
    print(f"WSI Viewer\nSlides folder: {SLIDES_DIR} ({len(found)} slide(s) found)\n-> http://{host}:{port}/")
    app.run(host=host, port=port, threaded=True)
