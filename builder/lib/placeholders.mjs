// Finds Podium's placeholder QR on rendered pages. Authors of PowerPoint and PDF decks put the image from
// /j/placeholder.png on a slide, any size, anywhere; while presenting, the viewer covers it with the live join QR.
// Runs as the deck user. Only pages that show a square picture are rendered (`pdfimages -list` says which, without
// rendering anything), in grayscale (pdftoppm -gray writes binary PGM, so no image decoder is needed), and jsQR does the
// finding and decoding.
//   node lib/placeholders.mjs --pdf <deck.pdf> <work-dir>
//       prints {"join":[{"slide":n,"x":..,"y":..,"w":..,"h":..}],"scanned":n,"pages":n} (boxes as fractions of the page)
//   node lib/placeholders.mjs <dir-of-pgm-pages>   scans pages rendered already
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);

/** The placeholder encodes the generic join page with a #podium fragment; the host is whichever Podium made it. */
export function isPlaceholder(text) {
  return typeof text === 'string' && /^https?:\/\/[^/\s]+\/j#podium$/i.test(text.trim());
}

/** Binary PGM (P5, 8-bit) as { width, height, gray }; null for anything else. */
export function parsePgm(buf) {
  if (!buf || buf.length < 8 || buf[0] !== 0x50 || buf[1] !== 0x35) return null;
  // Header: magic, width, height, maxval, separated by whitespace (comments start with #), then one whitespace byte.
  const fields = [];
  let i = 2;
  while (fields.length < 3 && i < buf.length) {
    while (i < buf.length && /\s/.test(String.fromCharCode(buf[i]))) i++;
    if (buf[i] === 0x23) { while (i < buf.length && buf[i] !== 0x0a) i++; continue; }
    let start = i;
    while (i < buf.length && buf[i] >= 0x30 && buf[i] <= 0x39) i++;
    if (i === start) return null;
    fields.push(Number(buf.subarray(start, i).toString('ascii')));
  }
  const [width, height, maxval] = fields;
  if (!(width > 0 && height > 0 && maxval > 0 && maxval < 256)) return null;
  i++; // the single whitespace byte after maxval
  if (buf.length - i < width * height) return null;
  return { width, height, gray: buf.subarray(i, i + width * height) };
}

function toRgba(gray) {
  const rgba = new Uint8ClampedArray(gray.length * 4);
  for (let i = 0, o = 0; i < gray.length; i++, o += 4) { rgba[o] = rgba[o + 1] = rgba[o + 2] = gray[i]; rgba[o + 3] = 255; }
  return rgba;
}

function paintWhite(rgba, width, height, x0, y0, x1, y1) {
  const xa = Math.max(0, Math.floor(x0)), xb = Math.min(width, Math.ceil(x1)), ya = Math.max(0, Math.floor(y0)), yb = Math.min(height, Math.ceil(y1));
  for (let y = ya; y < yb; y++) rgba.fill(255, (y * width + xa) * 4, (y * width + xb) * 4);
}

function loadJsQR() {
  const mod = require('jsqr');
  return typeof mod === 'function' ? mod : mod.default;
}

const OPTIONS = { inversionAttempts: 'dontInvert' };
const CORNERS = ['topLeftCorner', 'topRightCorner', 'bottomLeftCorner', 'bottomRightCorner'];

// jsQR reads one code per scan and finds none when two codes of the same size share the page (it pairs up their
// finder patterns): a join QR beside a feedback QR, say. Then these overlapping halves, quadrants and thirds are
// scanned (x0, y0, x1, y1 as fractions of the page) until one holds a code alone.
const REGIONS = [
  [0, 0, 0.55, 1], [0.45, 0, 1, 1],
  [0, 0, 1, 0.55], [0, 0.45, 1, 1],
  [0, 0, 0.55, 0.55], [0.45, 0, 1, 0.55], [0, 0.45, 0.55, 1], [0.45, 0.45, 1, 1],
  [0, 0, 0.4, 1], [0.3, 0, 0.7, 1], [0.6, 0, 1, 1],
];

/**
 * Whether the page shows a QR finder pattern anywhere: dark, light, dark, light, dark in proportion 1:1:3:1:1 along a
 * row, and again down the column through its middle at about the same scale (within half a module, or 1.5 px for the
 * soft edges of a small render). One cheap pass: every QR code has three of these, so a page without one (nearly
 * every slide, text included) never pays for a jsQR scan.
 */
export function hasFinderRuns(width, height, gray) {
  const fits = (run, n, unit) => Math.abs(run - n * unit) <= n * Math.max(1.5, unit / 2);
  const ratio = (a, b, c, d, e) => {
    const unit = (a + b + c + d + e) / 7;
    return a && b && c && d && e && unit >= 1 && fits(a, 1, unit) && fits(b, 1, unit) && fits(c, 3, unit) && fits(d, 1, unit) && fits(e, 1, unit) ? unit : 0;
  };
  const dark = (x, y) => gray[y * width + x] < 128;
  function vertical(x, y, unit) {
    const limit = Math.ceil(unit * 5);
    let up = y, down = y + 1, a = 0, b = 0, c = 0, d = 0, e = 0;
    while (up >= 0 && dark(x, up) && c <= limit) { c++; up--; }
    while (up >= 0 && !dark(x, up) && b <= limit) { b++; up--; }
    while (up >= 0 && dark(x, up) && a <= limit) { a++; up--; }
    while (down < height && dark(x, down) && c <= limit) { c++; down++; }
    while (down < height && !dark(x, down) && d <= limit) { d++; down++; }
    while (down < height && dark(x, down) && e <= limit) { e++; down++; }
    const v = ratio(a, b, c, d, e);
    return v > unit / 2 && v < unit * 2;
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let isDarkRun = gray[row] < 128, a = 0, b = 0, c = 0, d = 0, e = 0, runs = 0;
    for (let x = 0; x <= width; x++) {
      const px = x < width ? gray[row + x] < 128 : !isDarkRun;
      if (px === isDarkRun) { e++; continue; }
      if (isDarkRun && runs >= 4) {
        const unit = ratio(a, b, c, d, e);
        if (unit && vertical(Math.floor(x - e - d - c / 2), y, unit)) return true;
      }
      a = b; b = c; c = d; d = e; e = 1; isDarkRun = px; runs++;
    }
  }
  return false;
}

function crop(rgba, width, x0, y0, x1, y1) {
  const w = x1 - x0, out = new Uint8ClampedArray(w * (y1 - y0) * 4);
  for (let y = y0; y < y1; y++) out.set(rgba.subarray((y * width + x0) * 4, (y * width + x1) * 4), (y - y0) * w * 4);
  return out;
}

/** One code on the page with its corners in page pixels: from the whole page, else from the first region holding one. */
function scanOnce(rgba, width, height, jsQR, regions) {
  const whole = jsQR(rgba, width, height, OPTIONS);
  if (whole) return { code: whole, corners: CORNERS.map((k) => whole.location[k]) };
  for (const [fx0, fy0, fx1, fy1] of regions) {
    const x0 = Math.floor(fx0 * width), y0 = Math.floor(fy0 * height), x1 = Math.ceil(fx1 * width), y1 = Math.ceil(fy1 * height);
    const code = jsQR(crop(rgba, width, x0, y0, x1, y1), x1 - x0, y1 - y0, OPTIONS);
    if (code) return { code, corners: CORNERS.map((k) => ({ x: code.location[k].x + x0, y: code.location[k].y + y0 })) };
  }
  return null;
}

/**
 * Placeholder boxes on one page as fractions of the page: the symbol widened by its 4-module quiet zone, i.e. the
 * whole placeholder image, so the live QR (drawn with its own quiet zone) comes out the same size. Each code found is
 * painted over and the page is scanned again, so other QR codes on the slide (links to resources) are read and skipped.
 */
export function findOnPage(width, height, gray, jsQR = loadJsQR()) {
  if (!hasFinderRuns(width, height, gray)) return [];
  const rgba = toRgba(gray);
  const boxes = [];
  for (let found = 0; found < 6; found++) {
    const hit = scanOnce(rgba, width, height, jsQR, REGIONS);
    if (!hit || !hit.code.location) break;
    const xs = hit.corners.map((p) => p.x), ys = hit.corners.map((p) => p.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    if (!(x1 - x0 > 4 && y1 - y0 > 4)) break;
    if (isPlaceholder(hit.code.data)) {
      const modules = hit.code.version > 0 ? 17 + 4 * hit.code.version : 0;
      const pad = Math.max(x1 - x0, y1 - y0) * (modules ? 4 / modules : 0.1);
      const bx0 = Math.max(0, x0 - pad), by0 = Math.max(0, y0 - pad), bx1 = Math.min(width, x1 + pad), by1 = Math.min(height, y1 + pad);
      boxes.push({ x: round(bx0 / width), y: round(by0 / height), w: round((bx1 - bx0) / width), h: round((by1 - by0) / height) });
    }
    const m = Math.max(x1 - x0, y1 - y0) * 0.15;
    paintWhite(rgba, width, height, x0 - m, y0 - m, x1 + m, y1 + m);
  }
  return boxes;
}

const round = (v) => Math.round(v * 10000) / 10000;

/**
 * Every page in `dir`. pdftoppm names them <prefix>-<page number>.pgm (padded), which is the slide number, also when
 * only some pages were rendered; a file without a number takes its place in the file order.
 */
export function findInDir(dir, jsQR = loadJsQR()) {
  const files = readdirSync(dir).filter((f) => /\.pgm$/i.test(f)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const found = [];
  files.forEach((f, i) => {
    const page = parsePgm(readFileSync(join(dir, f)));
    if (!page) return;
    const numbered = /-(\d+)\.pgm$/i.exec(f);
    const slide = numbered ? Number(numbered[1]) : i + 1;
    for (const box of findOnPage(page.width, page.height, page.gray, jsQR)) found.push({ slide, ...box });
  });
  return found;
}

/**
 * Pages that could hold the placeholder, from `pdfimages -list` (page num type width height color comp bpc enc interp
 * object ID x-ppi y-ppi size ratio): a raster image about as wide as it is high, at least 48 px, and placed at least 8%
 * of the page wide when the page width is known (a tenth is the documented minimum). Photos, logos and icons are not
 * candidates, so most decks render no page at all.
 */
export function candidatePages(list, pageWidthPts = 0) {
  const pages = new Set();
  for (const line of String(list || '').split(/\r?\n/)) {
    const c = line.trim().split(/\s+/);
    if (c.length < 14 || !/^\d+$/.test(c[0]) || (c[2] !== 'image' && c[2] !== 'stencil')) continue;
    const page = Number(c[0]), w = Number(c[3]), h = Number(c[4]), xppi = Number(c[12]);
    if (!(w >= 48 && h >= 48) || Math.abs(w - h) > 0.06 * Math.max(w, h)) continue;
    if (pageWidthPts > 0 && xppi > 0 && (w / xppi) * 72 < 0.08 * pageWidthPts) continue;
    pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

/** Runs of consecutive pages as [first, last], one pdftoppm call each. */
export function pageRuns(pages) {
  const runs = [];
  for (const p of pages) {
    const last = runs[runs.length - 1];
    if (last && p === last[1] + 1) last[1] = p; else runs.push([p, p]);
  }
  return runs;
}

const runTool = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * The placeholder boxes of a PDF (PowerPoint decks arrive converted): renders the candidate pages in grayscale at
 * 1280 px into `dir` and scans them. Without pdfimages every page is rendered; without pdfinfo no page is ruled out by
 * its placed size. `tool` runs a poppler command and returns its output (replaceable for tests).
 */
export function scanPdf(pdf, dir, tool = runTool, jsQR = undefined) {
  let info = '';
  try { info = tool('pdfinfo', [pdf]); } catch { /* no page size: no placement filter */ }
  const pageWidth = Number(/^Page size:\s+([\d.]+) x/m.exec(info)?.[1]) || 0;
  const pages = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]) || null;
  let candidates = null;
  try { candidates = candidatePages(tool('pdfimages', ['-list', pdf]), pageWidth); } catch { /* render every page */ }
  if (candidates && candidates.length === 0) return { join: [], scanned: 0, pages };
  const render = (range) => tool('pdftoppm', ['-gray', '-scale-to-x', '1280', '-scale-to-y', '-1', ...range, pdf, join(dir, 'p')]);
  if (candidates) for (const [first, last] of pageRuns(candidates)) render(['-f', String(first), '-l', String(last)]);
  else render([]);
  return { join: findInDir(dir, jsQR ?? loadJsQR()).slice(0, 20), scanned: candidates ? candidates.length : pages, pages };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [first, pdf, dir] = process.argv.slice(2);
  if (first === '--pdf' && pdf && dir) console.log(JSON.stringify(scanPdf(pdf, dir)));
  else if (first && !first.startsWith('-')) console.log(JSON.stringify({ join: findInDir(first).slice(0, 20) }));
  else { console.error('usage: node lib/placeholders.mjs --pdf <deck.pdf> <work-dir> | <dir-of-pgm-pages>'); process.exit(2); }
}
