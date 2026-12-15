// Slidev decks with `routerMode: hash`: the builder's slide sheet must show every slide (not slide 1 each time), and
// Podium's path links (/d/<slug>/5, /presenter/, /overview/) must land where they point. Builds a six-slide deck in
// both routing modes the way the builder does (its bundled Slidev, the Podium addon in the headmatter, Podium's meta
// tags), runs builder/sheet.mjs on each and opens the path links in Chromium.
// Usage: node tests/smoke/slidev-routing.mjs   (after `npm ci` in builder/ and `npx playwright install chromium`)
//        SLIDEV_NODE_MODULES=<a deck's node_modules> node tests/smoke/slidev-routing.mjs   builds with that deck's Slidev
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const builder = resolve(here, '../../builder');
const require = createRequire(join(builder, 'package.json'));
const { chromium } = require('playwright-chromium');

const COLORS = ['#e53e3e', '#38a169', '#3182ce', '#d69e2e', '#805ad5', '#dd6b20'];
const failures = [];
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`); if (!ok) failures.push(name); };

function deck(mode) {
  const head = ['---', 'theme: default', `title: ${mode} routing`, 'transition: slide-left', ...(mode === 'hash' ? ['routerMode: hash'] : []), 'addons:', "  - '@/.podium-addon'", '---', ''];
  const slides = COLORS.map((c, i) => `<div class="absolute inset-0" style="background:${c}"></div>\n\n<h1 class="relative">Slide ${i + 1}</h1>\n`);
  return head.join('\n') + slides.join('\n---\n\n');
}

const work = mkdtempSync(join(tmpdir(), 'podium-slidev-'));
const browser = await chromium.launch();
try {
  // A real directory, as the builder makes it: through a symlink Vite resolves the theme outside the project root.
  cpSync(process.env.SLIDEV_NODE_MODULES || join(builder, 'node_modules'), join(work, 'node_modules'), { recursive: true });
  cpSync(join(builder, 'addon'), join(work, '.podium-addon'), { recursive: true });
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'podium-deck', private: true, type: 'module' }));
  console.log(`Slidev ${JSON.parse(readFileSync(join(work, 'node_modules', '@slidev', 'cli', 'package.json'), 'utf8')).version}`);
  for (const mode of ['hash', 'path']) {
    writeFileSync(join(work, `${mode}.md`), deck(mode));
    try {
      execFileSync(process.execPath, [join(work, 'node_modules', '@slidev', 'cli', 'bin', 'slidev.mjs'), 'build', `${mode}.md`, '--base', `/d/test-${mode}/`, '--out', `site-${mode}`], { cwd: work, stdio: 'pipe', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=1536' } });
    } catch (e) { console.error(String(e.stdout || ''), String(e.stderr || '')); throw new Error(`slidev build of the ${mode} deck failed`); }
    const index = join(work, `site-${mode}`, 'index.html');
    writeFileSync(index, readFileSync(index, 'utf8').replace('<head>', `<head><meta name="podium-build" content="test"><meta name="podium-slug" content="test-${mode}"><meta name="podium-addon" content="3.2">`));
  }

  // 1. The slide sheet: every preview shows its own slide.
  const sampler = await browser.newPage();
  const slideOf = async (file) => {
    const rgb = await sampler.evaluate(async (b64) => {
      const img = new Image(); img.src = `data:image/jpeg;base64,${b64}`; await img.decode();
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      return [...g.getImageData(Math.round(c.width * 0.08), Math.round(c.height * 0.85), 1, 1).data.slice(0, 3)];
    }, readFileSync(file).toString('base64'));
    const distance = (hex) => [1, 3, 5].reduce((s, o, i) => s + (parseInt(hex.slice(o, o + 2), 16) - rgb[i]) ** 2, 0);
    const best = COLORS.map((c, i) => [distance(c), i + 1]).sort((a, b) => a[0] - b[0])[0];
    return best[0] < 3000 ? best[1] : '?';
  };
  for (const mode of ['hash', 'path']) {
    const out = join(work, `sheet-${mode}`);
    mkdirSync(join(out, 'previews'), { recursive: true });
    const t0 = Date.now();
    const geometry = JSON.parse(execFileSync(process.execPath, [join(builder, 'sheet.mjs'), '--site', join(work, `site-${mode}`), `/d/test-${mode}/`, '6', '6', join(out, 'slides.jpg'), join(out, 'previews')], { encoding: 'utf8', timeout: 240000 }).trim().split('\n').pop());
    const shown = [];
    for (const f of readdirSync(join(out, 'previews')).sort()) shown.push(await slideOf(join(out, 'previews', f)));
    check(`${mode} routing: the slide sheet shows every slide`, geometry.count === 6 && shown.join(',') === '1,2,3,4,5,6', `previews show [${shown.join(', ')}] in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }

  // 2. Podium's path links, served the way Podium serves a deck (anything that is not a file is the deck's index.html).
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json' };
  for (const [mode, links] of [['hash', [['4', 'slide 4'], ['presenter/', 'presenter'], ['overview/', 'overview'], ['4#/2', 'slide 2'], ['', 'slide 1']]], ['path', [['4', 'slide 4'], ['presenter/', 'presenter']]]]) {
    const site = join(work, `site-${mode}`), base = `/d/test-${mode}/`;
    const server = createServer((req, res) => {
      let p = decodeURIComponent(req.url.split('?')[0]);
      p = p.startsWith(base) ? p.slice(base.length) : p.replace(/^\/+/, '');
      let file = join(site, p);
      if (!file.startsWith(site) || !existsSync(file) || statSync(file).isDirectory()) file = join(site, 'index.html');
      res.setHeader('content-type', types[extname(file)] || 'application/octet-stream');
      res.end(readFileSync(file));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${server.address().port}`;
    for (const [path, expected] of links) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await page.goto(origin + base + path, { waitUntil: 'networkidle' });
      await page.waitForTimeout(800);
      const r = await page.evaluate(() => ({ address: location.pathname + location.hash, route: location.hash.replace(/^#\/?/, '') || location.pathname.split('/').filter(Boolean).slice(2).join('/') }));
      const landed = /^presenter/.test(r.route) ? 'presenter' : /^overview/.test(r.route) ? 'overview' : `slide ${r.route.split('/')[0] || '1'}`;
      check(`${mode} routing: ${base}${path} opens ${expected}`, landed === expected, `landed on ${landed}, address ${r.address}`);
      await page.close();
    }
    server.close();
  }
} finally {
  await browser.close();
  rmSync(work, { recursive: true, force: true });
}

if (failures.length) { console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`); process.exit(1); }
console.log('\nslidev routing OK');
