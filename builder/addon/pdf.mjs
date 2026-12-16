// Loaded by Node only in the `slidev export` process. Slidev owns the browser and the PDF (including slide ranges,
// click steps, links and metadata), but its CLI has no option for reduced motion. Ask the deck's own Playwright for it
// before any slide mounts: a component can build its static view instead of starting a chain of JS timers.
import { isMainThread } from 'node:worker_threads';

// Workers started by Vite inherit --import too. Only the CLI launches the exporter.
if (isMainThread) {
  const { chromium } = await import('playwright-chromium');
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options) => {
    const browser = await launch(options);
    const newContext = browser.newContext.bind(browser);
    browser.newContext = async (options) => {
      const context = await newContext({ ...options, reducedMotion: 'reduce' });
      await context.addInitScript(preparePrint);
      return context;
    };
    return browser;
  };
}

// Runs in Chromium. Slidev uses screen media even for PDF, so @media print rules don't apply.
function preparePrint() {
  if (window !== window.top) return;
  window.addEventListener('beforeprint', () => {
    // Chromium paginates before applying transforms. Even a centred group can have a child moved onto the next
    // page if its untransformed bottom crosses the page boundary. Make each fixed-size slide indivisible.
    const style = document.createElement('style');
    style.textContent = '#print-content > .print-slide-container { display: inline-block; vertical-align: top }';
    document.head.append(style);

    // Finish finite CSS and Web Animations (including delayed ones). Disabling them instead would lose the end
    // state of a reveal with animation-fill-mode: forwards. Loops and zero-rate animations have no finish time.
    for (const animation of document.getAnimations()) {
      if (animation.playState === 'finished' || !animation.playbackRate) continue;
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
    }
  }, { once: true });
}
