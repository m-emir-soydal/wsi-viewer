# WSI Viewer

A browser viewer for whole-slide images (SVS and similar formats). You can zoom, measure and annotate.

- **Example slides** are stored on the server. The server streams them as Deep Zoom tiles with [OpenSlide](https://openslide.org/).
- **Your own files** are read by your browser, directly from your computer, with geotiff.js. They are **never uploaded**. The server has no upload endpoint.
- There are no accounts and no database. Annotations are saved in each user's browser. Users can export and import them as GeoJSON.

## Features

- Smooth pan and zoom (OpenSeadragon) with an overview map, a magnification readout (based on the scan objective), presets (1.25×–40×), typed magnification, a scale bar and cursor coordinates.
- Annotation tools: point, rectangle, polygon and freehand. Use the select tool to move shapes or drag their corners.
- Classes with colors and show/hide. You can add, rename and recolor classes. Each class shows its count and total area.
- Area and perimeter in µm² and µm, from the slide's pixel size. If the pixel size is unknown, values are in pixels.
- Ruler: use the `L` tool, or right-drag with any tool.
- Undo and redo (`Ctrl/⌘+Z`, `Ctrl/⌘+Shift+Z`). Annotations save automatically in the browser (IndexedDB).
- GeoJSON export and import, compatible with QuPath. Coordinates are level-0 slide pixels, with the origin at the top left.
- Slide info: dimensions, pixel size, objective, pyramid levels, label and macro images, and all properties.
- Display: brightness, contrast and saturation (display only), pixel smoothing, and JPEG or PNG tiles. You can save the current view as a PNG with annotations and the scale bar.
- Deep links for server examples: `/#slide=<file>&view=x,y,w,h`.

Press `?` in the app to see all keyboard shortcuts.

## File support

| Where | Formats |
|---|---|
| Server examples (OpenSlide) | SVS, TIFF, NDPI, VMS/VMU, SCN, MRXS, SVSLIDE, BIF, CZI |
| User files (in the browser) | Aperio SVS (JPEG), pyramidal TIFF / OME-TIFF, JPEG, PNG. Leica SCN and Ventana BIF may work. |

Browsers cannot decode NDPI, MRXS, CZI, DICOM or JPEG 2000-compressed SVS. To view these files without sending them anywhere, run the viewer on your own computer (see below) and put the file in `slides/`.

## Run it

You need Python 3.9 or newer. The OpenSlide library comes from the `openslide-bin` package, so you do not have to install it separately.

macOS / Linux:

```bash
./run.sh
```

Windows: double-click `run.bat`.

Both scripts create a `.venv`, install `requirements.txt` and start the server at http://127.0.0.1:5000.

To do the same steps manually:

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python app.py
```

## Deploy on a server

1. Copy the project to the server, including the example slides in `slides/` (see [Example slides](#example-slides) about the 177 MB file and Git).
2. Install the dependencies (see above). For production, also install `gunicorn` and use it instead of the Flask development server:

   ```bash
   .venv/bin/pip install gunicorn
   .venv/bin/gunicorn --bind 0.0.0.0:5000 --workers 2 --threads 8 app:app
   ```

3. Put a reverse proxy with HTTPS (nginx, Caddy) in front of it.

Configuration (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `SLIDES_DIR` | `./slides` | Folder with the example slides. All readable slides in it are listed. |
| `HOST` / `PORT` | `127.0.0.1` / `5000` | Listen address for `python app.py`. |

To add or remove examples, add files to the folder or delete them. The list updates on the next page load. You do not need to restart the server.

The page loads OpenSeadragon and geotiff-tilesource from the jsDelivr CDN (with cdnjs and unpkg as fallbacks). Users' browsers therefore need internet access to those CDNs.

## Privacy model

- The server does only these things: it lists the files in `SLIDES_DIR`, it serves their tiles and metadata, and it serves the static page.
- A file that a user opens goes through the browser's File API. The browser reads only the byte ranges it needs. The file's contents never go into a network request.
- Annotations, measurements, classes and preferences are stored in the user's browser (IndexedDB and localStorage). They never go to the server. If a user clears their site data, these are deleted, so tell users to export GeoJSON for anything they want to keep.
- For local files, annotations are linked to the file name and size. If you open the same file again, its annotations come back.

## Project layout

```
app.py                  Flask + OpenSlide Deep Zoom tile server (read-only)
slides/                 Example slides (CMU-1.svs and CMU-1-Small-Region.svs from the OpenSlide test data)
static/index.html       Page layout
static/css/viewer.css   Styles
static/js/main.js       App start, slide list, server/local loading, side panel
static/js/viewer.js     OpenSeadragon setup, zoom controls, scale bar, snapshot
static/js/annotations.js  Annotation tools, overlay, measurements, GeoJSON
static/js/local-tiff.js In-browser reading of local TIFF/SVS files
static/js/store.js      Browser storage (IndexedDB / localStorage)
static/js/util.js       Small helpers
```

## Example slides

Both examples come from the [OpenSlide test data](https://openslide.cs.cmu.edu/download/openslide-testdata/Aperio/). Their license is CC0-1.0 (public domain), as listed in the test data's `index.json`.

| File | Size | Dimensions | Pyramid levels | Pixel size / objective |
|---|---|---|---|---|
| `CMU-1.svs` | 177 MB | 46000 × 32914 px | ÷1, ÷4, ÷16 | 0.499 µm/px, 20× |
| `CMU-1-Small-Region.svs` | 1.8 MB | 2220 × 2967 px | ÷1 only | 0.499 µm/px, 20× |

`CMU-1.svs` is a full slide. Use it to show zooming across real pyramid levels. The small file is a region cut from it.

SHA-256 checksums, to check a copy:

```
00a3d54482cd707abf254fe69dccc8d06b8ff757a1663f1290c23418c480eb30  CMU-1.svs
ed92d5a9f2e86df67640d6f92ce3e231419ce127131697fbbce42ad5e002c8a7  CMU-1-Small-Region.svs
```

`CMU-1.svs` is larger than GitHub's 100 MB file limit, so this repository does not include it. Download it from the [OpenSlide test data](https://openslide.cs.cmu.edu/download/openslide-testdata/Aperio/) and put it in `slides/`. If you deploy with Git, copy that file to the server's `slides/` folder separately (for example with `scp`).

## Third-party software

Flask, Pillow, OpenSlide (openslide-python, openslide-bin), OpenSeadragon and geotiff-tilesource (which includes geotiff.js). Check their licenses before you publish. This note is not legal advice.
