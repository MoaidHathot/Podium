// Run the builder on a real Slidev deck and check what made it into the PDF, including the positions on the page.
// Usage: node tests/smoke/slidev-pdf.mjs (builder dependencies, Playwright Chromium and Poppler on PATH).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildSlidev } from '../../builder/kinds/slidev.mjs';

// The speaker row fits comfortably after translation, but before translation it spans y=505..558 on a 552px page.
// The next slide has a timed Vue reveal, a delayed CSS reveal, an infinite animation and an ordinary Slidev click.
const slides = `---
theme: default
fonts:
  provider: none
canvasWidth: 980
aspectRatio: 16/9
routerMode: hash
layout: cover
---

<div style="position:absolute;left:50px;top:50%;width:480px;transform:translateY(-56%)">
  <div style="height:229px">Conference</div>
  <div style="display:flex;align-items:center;gap:14px">
    <div style="width:53px;height:53px;border-radius:50%;background:blue"></div>
    <div style="font-size:16px;line-height:22px">SpeakerName<br>SpeakerRole</div>
  </div>
</div>

---

<script setup>
import { ref } from 'vue'
const ready = ref(matchMedia('(prefers-reduced-motion: reduce)').matches)
if (!ready.value) setTimeout(() => { ready.value = true }, 60000)
</script>

<div class="pulse">Examples</div>
<div>{{ ready ? 'FullGrid' : 'InProgress' }}</div>
<div class="reveal">FinalCaption</div>
<div v-click>LastClick</div>

<style>
@keyframes appear { from { opacity: 0 } to { opacity: 1 } }
.pulse { animation: appear 2s infinite alternate }
.reveal { position: absolute; left: 200px; top: 230px; width: 300px; height: 100px; background: lime;
  opacity: 0; animation: appear 1s 60s forwards }
</style>
`;

const here = resolve(import.meta.dirname, '../../builder');
const workRoot = mkdtempSync(join(tmpdir(), 'podium-slidev-pdf-'));
const deck = join(workRoot, 'repo'), out = join(workRoot, 'out');
try {
  mkdirSync(deck);
  mkdirSync(out);
  writeFileSync(join(deck, 'slides.md'), slides);
  const result = { warnings: [] };
  await buildSlidev({
    here, workRoot, deckPath: '', entry: 'slides.md', slug: 'test-pdf', buildId: 'test', basePath: '/d/test-pdf/',
    exportPdf: true, require: createRequire(join(here, 'package.json')), log: console.log, remainingMs: () => 180000,
    ownForDeck() {}, mkdirForDeck: (d) => mkdirSync(d, { recursive: true }), addAnnotation() {},
    copyTreeForDeck: (from, to) => cpSync(from, to, { recursive: true }),
    run(cmd, args, { cwd, envExtra, timeoutMs }) {
      execFileSync(cmd, args, { cwd, env: { ...process.env, ...envExtra }, timeout: timeoutMs || 180000, stdio: ['ignore', 'ignore', 'inherit'] });
      return { code: 0 };
    },
  }, deck, out, result);
  assert.ok(result.hasPdf, result.warnings.join('; '));
  const pdf = join(out, 'deck.pdf');
  const xml = execFileSync('pdftotext', ['-bbox', pdf, '-'], { encoding: 'utf8' });
  const pages = [...xml.matchAll(/<page\b[^>]*height="([\d.]+)"[^>]*>([\s\S]*?)<\/page>/g)];
  assert.equal(pages.length, 2, 'one PDF page per slide');
  const [, height, cover] = pages[0];
  for (const word of ['SpeakerName', 'SpeakerRole']) {
    const bottom = new RegExp(`<word [^>]*yMax="([\\d.]+)"[^>]*>${word}</word>`).exec(cover)?.[1];
    assert.ok(bottom && Number(bottom) < Number(height) * 0.8, `${word} should fit above the footer on page 1, bottom=${bottom} of ${height}`);
  }
  const content = pages[1][2];
  assert.doesNotMatch(content, /SpeakerName|SpeakerRole|InProgress/);
  for (const word of ['FullGrid', 'FinalCaption', 'LastClick']) assert.match(content, new RegExp(`>${word}</word>`));

  // pdftotext can find fully transparent text too. Sample inside the blue avatar and the delayed green caption.
  function pixel(page, x, y) {
    const ppm = execFileSync('pdftoppm', ['-f', page, '-l', page, '-singlefile', '-r', 96, '-x', x, '-y', y, '-W', 1, '-H', 1, pdf].map(String));
    return [...ppm.subarray(-3)];
  }
  assert.deepEqual(pixel(1, 76, 374), [0, 0, 255], 'portrait should be beside the speaker above the footer');
  assert.deepEqual(pixel(2, 450, 300), [0, 255, 0], 'delayed animation should have reached full opacity');
  console.log('Slidev PDF OK: both speaker lines above the footer, timed reveal, delayed CSS animation and final click visible');
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
