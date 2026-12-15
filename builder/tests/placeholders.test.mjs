import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isPlaceholder, parsePgm, findOnPage, findInDir, hasFinderRuns, candidatePages, pageRuns, scanPdf } from '../lib/placeholders.mjs';
import { PLACEHOLDER, DECK, RESOURCE, JOIN_PAGE } from './fixtures/qr-codes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const builder = join(here, '..');
const jsQR = createRequire(import.meta.url)('jsqr');

/** A blank grayscale page, as `pdftoppm -gray -scale-to-x 1280` renders a 16:9 slide. */
const blank = (width = 1280, height = 720, shade = 255) => ({ width, height, gray: new Uint8Array(width * height).fill(shade) });

/**
 * Puts a QR image on the page the way a slide shows /j/placeholder.png: the symbol inside its 4-module white quiet
 * zone, `size` px square at (left, top). Every pixel averages 4x4 samples, so a fractional module size comes out with
 * gray edges, like a real render.
 */
function paste(page, code, left, top, size) {
  const n = code.rows.length + 8, module = size / n;
  for (let py = Math.max(0, Math.floor(top)); py < Math.min(page.height, Math.ceil(top + size)); py++) {
    for (let px = Math.max(0, Math.floor(left)); px < Math.min(page.width, Math.ceil(left + size)); px++) {
      let sum = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const u = (px + (sx + 0.5) / 4 - left) / module, v = (py + (sy + 0.5) / 4 - top) / module;
        if (u < 0 || v < 0 || u >= n || v >= n) { sum += page.gray[py * page.width + px]; continue; }
        const row = code.rows[Math.floor(v) - 4];
        sum += row !== undefined && row[Math.floor(u) - 4] === '#' ? 0 : 255;
      }
      page.gray[py * page.width + px] = Math.round(sum / 16);
    }
  }
  return page;
}

/** Binary PGM, as pdftoppm -gray writes it. */
const pgm = (page, comment) => Buffer.concat([Buffer.from(`P5\n${comment ? `# ${comment}\n` : ''}${page.width} ${page.height}\n255\n`, 'ascii'), Buffer.from(page.gray)]);

/** jsQR that remembers what it decoded, to tell codes that were read and skipped from codes that were missed. */
function spy() {
  const seen = [];
  const fn = (...args) => { const code = jsQR(...args); if (code) seen.push(code.data); return code; };
  return { fn, seen };
}

/** The box must cover the pasted image (symbol and quiet zone) to within half a module. */
function assertCovers(box, page, left, top, size) {
  const slack = size / (PLACEHOLDER.rows.length + 8) / 2;
  const expect = { x: left / page.width, y: top / page.height, w: size / page.width, h: size / page.height };
  const tolerance = { x: slack / page.width, y: slack / page.height, w: 2 * slack / page.width, h: 2 * slack / page.height };
  for (const k of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(box[k] - expect[k]) <= tolerance[k], `${k}: ${box[k]} is not within ${tolerance[k].toFixed(4)} of ${expect[k].toFixed(4)}`);
}

test('only the generic join page marked #podium is the placeholder', () => {
  for (const s of [PLACEHOLDER.url, 'http://localhost:5199/j#podium', '  https://slides.example/j#podium\n', 'HTTPS://SLIDES.EXAMPLE/J#PODIUM']) assert.ok(isPlaceholder(s), s);
  for (const s of [JOIN_PAGE.url, DECK.url, RESOURCE.url, 'https://podium.example.com/j/ABC-234', 'https://podium.example.com/j/#podium', 'https://evil.example/x/j#podium',
    'https://podium.example.com/j#podium-not', 'ftp://podium.example.com/j#podium', 'j#podium', '', null, undefined, 42]) assert.equal(isPlaceholder(s), false, String(s));
});

test('PGM pages parse, comments and all; colour, ASCII, 16-bit and truncated files are refused', () => {
  const page = paste(blank(64, 48), PLACEHOLDER, 4, 4, 40);
  const parsed = parsePgm(pgm(page, 'pdftoppm'));
  assert.equal(parsed.width, 64);
  assert.equal(parsed.height, 48);
  assert.deepEqual([...parsed.gray], [...page.gray]);
  assert.equal(parsePgm(Buffer.concat([Buffer.from('P6\n2 2\n255\n'), Buffer.alloc(12)])), null);
  assert.equal(parsePgm(Buffer.from('P2\n2 2\n255\n0 0 0 0\n')), null);
  assert.equal(parsePgm(Buffer.concat([Buffer.from('P5\n2 2\n65535\n'), Buffer.alloc(8)])), null);
  assert.equal(parsePgm(Buffer.concat([Buffer.from('P5\n4 4\n255\n'), Buffer.alloc(10)])), null);
  assert.equal(parsePgm(Buffer.alloc(0)), null);
  assert.equal(parsePgm(null), null);
});

test('the placeholder is found where it sits on the slide, and another QR code beside it is read and left alone', () => {
  // A dark slide with a resource QR on the left and the placeholder image (white quiet zone and all) on the right.
  const page = blank(1280, 720, 40);
  paste(page, RESOURCE, 96, 380, 230);
  paste(page, PLACEHOLDER, 820, 150, 370);
  const { fn, seen } = spy();
  const boxes = findOnPage(page.width, page.height, page.gray, fn);
  assert.equal(boxes.length, 1);
  assertCovers(boxes[0], page, 820, 150, 370);
  assert.deepEqual(seen.sort(), [PLACEHOLDER.url, RESOURCE.url].sort());
});

test('slides whose QR codes are not the placeholder get no box', () => {
  const page = blank();
  paste(page, DECK, 120, 200, 300);
  paste(page, JOIN_PAGE, 760, 200, 300); // the generic join page itself, without the #podium mark
  const { fn, seen } = spy();
  assert.deepEqual(findOnPage(page.width, page.height, page.gray, fn), []);
  assert.deepEqual(seen.sort(), [DECK.url, JOIN_PAGE.url].sort());
  assert.deepEqual(findOnPage(1280, 720, blank().gray), []);
});

test('codes of the same size side by side, stacked, in a row or in a grid are told apart', () => {
  // jsQR alone reads none of these pages: it pairs up finder patterns of different codes.
  const layouts = {
    'side by side': [[RESOURCE, 120, 200, 300], [PLACEHOLDER, 760, 200, 300]],
    'stacked': [[PLACEHOLDER, 490, 20, 330], [DECK, 490, 370, 330]],
    'three in a row': [[DECK, 40, 240, 260], [PLACEHOLDER, 510, 240, 260], [RESOURCE, 980, 240, 260]],
    'a grid': [[DECK, 300, 30, 300], [RESOURCE, 680, 30, 300], [JOIN_PAGE, 300, 390, 300], [PLACEHOLDER, 680, 390, 300]],
    'small, side by side': [[RESOURCE, 400.4, 300.2, 128], [PLACEHOLDER, 700.7, 300.2, 128]],
  };
  for (const [name, items] of Object.entries(layouts)) {
    const page = blank();
    for (const [code, left, top, size] of items) paste(page, code, left, top, size);
    assert.equal(jsQR(new Uint8ClampedArray(page.gray.length * 4).map((_, i) => (i % 4 === 3 ? 255 : page.gray[i >> 2])), page.width, page.height, { inversionAttempts: 'dontInvert' }), null, `${name}: jsQR alone reads it`);
    const { fn, seen } = spy();
    const boxes = findOnPage(page.width, page.height, page.gray, fn);
    assert.equal(boxes.length, 1, name);
    const [, left, top, size] = items.find(([code]) => code === PLACEHOLDER);
    assertCovers(boxes[0], page, left, top, size);
    assert.deepEqual(seen.sort(), items.map(([code]) => code.url).sort(), `${name}: every code is read once`);
  }
});

test('only pages with a finder pattern on them are scanned at all', () => {
  assert.equal(hasFinderRuns(1280, 720, blank().gray), false);
  assert.equal(hasFinderRuns(1280, 720, blank(1280, 720, 30).gray), false);
  const stripes = blank();
  for (let i = 0; i < stripes.gray.length; i++) stripes.gray[i] = (i % 1280) % 40 < 20 ? 0 : 255;
  assert.equal(hasFinderRuns(1280, 720, stripes.gray), false);
  // Text: thousands of short strokes, which line up 1:1:3:1:1 along rows here and there, but not down the column too.
  const text = blank();
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let k = 0; k < 4000; k++) {
    const x = Math.floor(rnd() * 1240), y = Math.floor(rnd() * 690), w = 1 + Math.floor(rnd() * 6), h = 8 + Math.floor(rnd() * 14);
    for (let yy = y; yy < y + h; yy++) text.gray.fill(20, yy * 1280 + x, yy * 1280 + x + w);
  }
  assert.equal(hasFinderRuns(1280, 720, text.gray), false);
  // Such pages never cost a jsQR scan (the expensive part on a busy slide).
  for (const page of [blank(), stripes, text]) {
    const { fn, seen } = spy();
    let calls = 0;
    assert.deepEqual(findOnPage(1280, 720, page.gray, (...a) => { calls++; return fn(...a); }), []);
    assert.equal(calls, 0);
    assert.deepEqual(seen, []);
  }
  assert.equal(hasFinderRuns(1280, 720, paste(blank(), PLACEHOLDER, 1100.3, 560.6, 128).gray), true);
  assert.equal(hasFinderRuns(1280, 720, paste(blank(1280, 720, 40), DECK, 50, 50, 600).gray), true);
  assert.equal(hasFinderRuns(1280, 720, paste(text, RESOURCE, 500, 300, 200).gray), true);
});

test('a placeholder a tenth of the slide wide, at a fractional position with soft edges, is still found', () => {
  const page = blank();
  paste(page, PLACEHOLDER, 1100.3, 560.6, 128); // 3.5 px per module
  const boxes = findOnPage(page.width, page.height, page.gray);
  assert.equal(boxes.length, 1);
  assertCovers(boxes[0], page, 1100.3, 560.6, 128);
});

test('slides are the page numbers in pdftoppm\'s file names, and the command prints the boxes as one JSON line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-ph-'));
  try {
    // Only some pages rendered (pdftoppm -f/-l keeps the page number in the name, padded to the document's length).
    writeFileSync(join(dir, 'p-01.pgm'), pgm(blank()));
    writeFileSync(join(dir, 'p-02.pgm'), pgm(paste(blank(), DECK, 100, 100, 300)));
    writeFileSync(join(dir, 'p-03.pgm'), pgm(paste(blank(), PLACEHOLDER, 700, 200, 360), 'join slide'));
    writeFileSync(join(dir, 'p-10.pgm'), pgm(paste(blank(), PLACEHOLDER, 40, 40, 300)));
    writeFileSync(join(dir, 'notes.txt'), 'not a page');
    const found = findInDir(dir);
    assert.deepEqual(found.map((f) => f.slide), [3, 10]);
    const out = execFileSync(process.execPath, [join(builder, 'lib', 'placeholders.mjs'), dir], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), { join: found });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// What `pdfimages -list` prints (poppler 24), on a 960 x 540 pt deck.
const LIST = `page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio
--------------------------------------------------------------------------------------------
   1     0 image    1920  1080  rgb     3   8  jpeg   no        12  0   144   144  245K 4.0%
   2     1 image      64    64  rgb     3   8  image  no        15  0   154   154  1.2K 9.8%
   2     2 smask      64    64  gray    1   8  image  no        15  0   154   154  120B 2.9%
   3     3 image     888   888  gray    1   8  image  no        18  0   224   224 9.1K 1.2%
   4     4 image     640   360  rgb     3   8  jpeg   no        21  0    72    72   30K 4.3%
   5     5 stencil   512   512  -       1   1  image  no        24  0   150   150 3.2K 1.3%
   6     6 image     900   880  gray    1   8  image  no        27  0   300   300 2.0K 0.3%
   7     7 image     888   888  gray    1   8  image  no        18  0  2000  2000 9.1K 1.2%
`;

test('candidate pages show a square picture big enough to be the placeholder', () => {
  // Photo (1), small logo and its soft mask (2), wide picture (4) and the placeholder drawn tiny (7) are not candidates;
  // the placeholder (3), a stencil image (5) and a nearly square picture (6) are.
  assert.deepEqual(candidatePages(LIST, 960), [3, 5, 6]);
  // Without the page size, only the shape and pixel size count.
  assert.deepEqual(candidatePages(LIST, 0), [2, 3, 5, 6, 7]);
  assert.deepEqual(candidatePages('', 960), []);
  assert.deepEqual(candidatePages('garbage\n1 2 3', 960), []);
  assert.deepEqual(pageRuns([1, 2, 3, 7, 9, 10]), [[1, 3], [7, 7], [9, 10]]);
  assert.deepEqual(pageRuns([]), []);
});

/** A stand-in for poppler: pdfinfo, pdfimages -list and pdftoppm writing PGM pages with `paint(page)` on them. */
function fakePoppler(dir, { pages, list, paint, noPdfimages = false }) {
  const calls = [];
  const tool = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'pdfinfo') return `Title:          Talk\nPages:          ${pages}\nPage size:      960 x 540 pts (...)\n`;
    if (cmd === 'pdfimages') { if (noPdfimages) throw new Error('spawnSync pdfimages ENOENT'); return list; }
    if (cmd === 'pdftoppm') {
      const f = args.indexOf('-f'), l = args.indexOf('-l');
      const first = f < 0 ? 1 : Number(args[f + 1]), last = l < 0 ? pages : Number(args[l + 1]);
      for (let p = first; p <= last; p++) writeFileSync(join(dir, `p-${String(p).padStart(String(pages).length, '0')}.pgm`), pgm(paint(p)));
      return '';
    }
    throw new Error(`unexpected ${cmd}`);
  };
  return { tool, calls, rendered: () => calls.filter(([c]) => c === 'pdftoppm').map((c) => c.slice(1).join(' ')) };
}

test('a PDF is rendered only on its candidate pages, and the placeholder is found there', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-pdf-'));
  try {
    const list = LIST.replace(/^ {3}3 /m, '   9 ').replace(/^ {3}6 /m, '  10 ').replace(/^ {3}5 /m, '   4 '); // candidates 4, 9, 10
    const poppler = fakePoppler(dir, { pages: 12, list, paint: (p) => (p === 9 ? paste(blank(), PLACEHOLDER, 760, 170, 380) : paste(blank(), DECK, 100, 100, 300)) });
    const r = scanPdf('deck.pdf', dir, poppler.tool);
    assert.deepEqual(poppler.rendered(), ['-gray -scale-to-x 1280 -scale-to-y -1 -f 4 -l 4 deck.pdf ' + join(dir, 'p'), '-gray -scale-to-x 1280 -scale-to-y -1 -f 9 -l 10 deck.pdf ' + join(dir, 'p')]);
    assert.equal(r.pages, 12);
    assert.equal(r.scanned, 3);
    assert.deepEqual(r.join.map((b) => b.slide), [9]);
    assertCovers(r.join[0], blank(), 760, 170, 380);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a PDF without a square picture renders nothing; without pdfimages every page is scanned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-pdf-'));
  try {
    const none = fakePoppler(dir, { pages: 30, list: LIST.split('\n').filter((l) => !/^\s+[3567] /.test(l)).join('\n'), paint: () => blank() });
    assert.deepEqual(scanPdf('deck.pdf', dir, none.tool), { join: [], scanned: 0, pages: 30 });
    assert.deepEqual(none.rendered(), []);
    const blind = fakePoppler(dir, { pages: 3, list: '', noPdfimages: true, paint: (p) => (p === 2 ? paste(blank(), PLACEHOLDER, 100, 100, 300) : blank()) });
    const r = scanPdf('deck.pdf', dir, blind.tool);
    assert.deepEqual(blind.rendered(), ['-gray -scale-to-x 1280 -scale-to-y -1 deck.pdf ' + join(dir, 'p')]);
    assert.equal(r.scanned, 3);
    assert.deepEqual(r.join.map((b) => b.slide), [2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The real tools on a real PDF (Chromium-printed, 960 x 540 pt): a text slide, a small square logo, the placeholder PNG
// placed at 760,170 (380 px square on a 1280 x 720 layout) on slide 3, and a wide picture. CI installs poppler-utils.
const hasPoppler = !spawnSync('pdfimages', ['-v']).error;
test('with poppler, only the slide holding the placeholder picture is rendered, and its box is where it was placed', { skip: hasPoppler ? false : 'poppler-utils is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-pdf-'));
  try {
    const out = execFileSync(process.execPath, [join(builder, 'lib', 'placeholders.mjs'), '--pdf', join(here, 'fixtures', 'join-slide.pdf'), dir], { encoding: 'utf8' });
    const r = JSON.parse(out.trim().split('\n').pop());
    assert.equal(r.pages, 4);
    assert.equal(r.scanned, 1, JSON.stringify(r));
    assert.deepEqual(r.join.map((b) => b.slide), [3]);
    assertCovers(r.join[0], blank(), 760, 170, 380);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
