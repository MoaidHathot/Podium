// Podium phone remote (v3): sends navigation, laser pointer, timer and screen commands over the deck's sync socket
// and shows the position reported by the presenting deck windows. Only presenters reach this page (server-enforced)
// and only their sockets may publish. Works for every deck kind Podium can drive (Slidev, presenterm, PowerPoint/PDF).
//   - current and next slide, either one large (layout switch or V, remembered per phone), drawn from the build's
//     per-slide previews over the slide sheet; the current one doubles as the laser pad; tapping a slide moves nothing
//   - speaker notes (current + next) with adjustable text size; agenda strip with on-pace indicator
//   - live session: Go live / Adjust / End, server-clock countdown, join code + QR, haptic time alerts, recap toast
//   - one timer control: the deck's shared timer when a deck window is connected, else a persisted local stopwatch
//   - swipe on the pad, lock screen for the lectern, wake lock, keyboard shortcuts
(function () {
  'use strict';
  const body = document.body;
  const slug = body.dataset.slug;
  const hasNotes = body.dataset.hasNotes === '1';
  const hasSheet = body.dataset.hasSheet === '1';
  const build = body.dataset.build || '';
  const isOwner = body.dataset.owner === '1';
  const knownTotal = Number(body.dataset.total) || 0;
  const $ = (id) => document.getElementById(id);
  const conn = $('conn'), pageEl = $('page'), totalEl = $('total'), clicksEl = $('clicks'), presenceEl = $('presence');
  let socket = null, backoff = 1000, canSend = false, closed = false;
  let current = 0, totalPages = knownTotal, windows = 0, viewers = 0;
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/sync/${encodeURIComponent(slug)}`;
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } } };
  const vibrate = (p) => { if (navigator.vibrate) try { navigator.vibrate(p); } catch { /* unsupported */ } };

  function setConn(text, cls) { conn.textContent = text; conn.className = 'conn ' + (cls || ''); }
  if (totalPages) totalEl.textContent = String(totalPages);

  // ---- Socket -------------------------------------------------------------------------------------------------
  function connect() {
    if (closed) return;
    try { socket = new WebSocket(url); } catch { return retry(); }
    socket.addEventListener('open', () => { backoff = 1000; setConn('connected', 'ok'); });
    socket.addEventListener('message', (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      switch (m.t) {
        case 'hello':
          canSend = !!m.canSend;
          if (!canSend) setConn('view only', 'bad');
          else socket.send(JSON.stringify({ t: 'hi', role: 'remote' }));
          showPresence(m);
          return;
        case 'presence': showPresence(m); return;
        case 'info': show(m.page, m.total, m.clicks, m.clicksTotal); return;
        case 'state':
          if (m.state && typeof m.state.page === 'number' && m.channel !== 'podium - pointer') show(m.state.page, null, m.state.clicks, m.state.clicksTotal);
          if (m.state && m.state.timer && typeof m.state.timer === 'object' && /- shared$/.test(String(m.channel || ''))) onSharedTimer(m.state.timer);
          return;
        case 'screen': $('black').setAttribute('aria-pressed', String(m.mode === 'black')); screenMode = m.mode || 'none'; renderJoinButton(); return;
        case 'session': onSessionMessage(m); return;
        case 'audience': aud.live = !!m.live; aud.muted = !!m.muted; aud.settings = m.settings || aud.settings; if (!aud.live) { aud.questions = []; aud.poll = null; aud.polls = []; aud.totals = {}; } renderAudience(); return;
        case 'reactions': aud.totals = m.totals || aud.totals; renderAudienceTotals(); return;
        case 'questions': { const before = aud.questions.length; aud.questions = Array.isArray(m.items) ? m.items : []; if (aud.questions.length > before && document.visibilityState === 'visible' && Date.now() - bootAt > 3000) vibrate([15, 40, 15]); renderAudience(); return; }
        case 'poll': aud.poll = m.poll || null; renderAudience(); return;
        case 'polls': aud.polls = Array.isArray(m.items) ? m.items : []; renderAudience(); return;
      }
    });
    socket.addEventListener('close', (ev) => { socket = null; setConn('disconnected', 'bad'); if (ev.code !== 4403 && ev.code !== 4404) retry(); });
    socket.addEventListener('error', () => {});
  }
  function retry() { if (closed) return; setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 15000); }

  function showPresence(m) {
    if (typeof m.viewers !== 'number') return;
    viewers = m.viewers;
    // Deck windows are the presenting instances this remote drives; a remote alone can move nothing.
    windows = typeof m.windows === 'number' ? m.windows : Math.max(0, (m.presenters || 1) - 1);
    presenceEl.textContent = `${viewers} watching${windows ? ` · ${windows} deck window${windows === 1 ? '' : 's'}` : ''}`;
    presenceEl.classList.toggle('nowindow', !windows);
    if (!windows) clicksEl.textContent = current ? 'deck window disconnected' : 'open the deck on the presenting machine';
    else if (!current) clicksEl.textContent = '';
    renderTimerScope();
  }

  function show(p, t, c, ct) {
    if (typeof p === 'number') { current = p; pageEl.textContent = String(p); if (p !== joinSlide()) lastNonJoinPage = p; }
    if (typeof t === 'number' && t > 0) { totalPages = t; totalEl.textContent = String(t); }
    clickInfo = typeof ct === 'number' && ct > 0 ? { at: Number(c) || 0, total: ct } : null;
    clicksEl.textContent = clickInfo ? `click ${clickInfo.at} / ${clickInfo.total}` : '';
    renderNotes();
    renderThumbs();
    markCurrentInGrid();
    renderAgenda();
    renderLocked();
    renderJoinButton();
  }

  function send(msg) {
    if (!socket || socket.readyState !== WebSocket.OPEN || !canSend) return false;
    socket.send(JSON.stringify(msg));
    return true;
  }
  function nav(action, extra) {
    if (send(Object.assign({ t: 'nav', action }, extra || {}))) vibrate(10);
  }

  $('next').addEventListener('click', () => nav('next'));
  $('prev').addEventListener('click', () => nav('prev'));
  $('first').addEventListener('click', () => nav('first'));
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]') || !$('locked').hidden) return;
    const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); nav('next'); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); nav('prev'); }
    else if (e.key === 'Home') nav('first');
    else if (e.key === 'End') nav('last');
    else if (e.key === 'b' || e.key === 'B') toggleBlack();
    else if ((e.key === 'g' || e.key === 'G') && hasSheet) openGoto();
    else if (e.key === 'q' || e.key === 'Q') toggleJoin();
    else if (e.key === 'l' || e.key === 'L') toggleLaser();
    else if (e.key === 't' || e.key === 'T') toggleTimer();
    else if (e.key === 'v' || e.key === 'V') setLayout(LAYOUTS[(LAYOUTS.indexOf(layout) + 1) % LAYOUTS.length]);
  });
  // Swipe on the pad (and on the slides, the current one only while the laser is off): left = next, right = previous.
  function swipeable(el, onSwipe) {
    let x0 = null, y0 = null, t0 = 0;
    el.addEventListener('touchstart', (e) => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now(); } }, { passive: true });
    el.addEventListener('touchend', (e) => {
      if (x0 === null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      x0 = y0 = null;
      if (Date.now() - t0 < 600 && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.5) onSwipe(dx < 0 ? 'next' : 'prev');
    }, { passive: true });
  }
  swipeable($('pad'), (dir) => nav(dir));
  swipeable($('stage-current'), (dir) => { if (!laserOn) nav(dir); });
  swipeable($('stage-next'), (dir) => nav(dir));

  // ---- Stage: the current slide (laser pad) and the next one, from the slide sheet with sharp previews on top --------
  let sheet = null; // {count, cols, rows, cellWidth, cellHeight, previewWidth?}
  let clickInfo = null; // {at, total} while the deck window reports click steps
  const sheetUrl = `/d/${encodeURIComponent(slug)}/slides.jpg?v=${encodeURIComponent(build)}`;
  const previewUrl = (n) => `/d/${encodeURIComponent(slug)}/_podium/previews/${n}.jpg?v=${encodeURIComponent(build)}`;
  // Slide `index` from the sheet. With `sharp`, the build's preview of that slide is a second background layer on top:
  // it covers the blurrier sheet tile once loaded, and a build without previews (or a missing one) leaves the tile.
  function tile(el, index, sharp) {
    if (!sheet || index < 1 || index > sheet.count) { el.hidden = true; return false; }
    const i = index - 1, col = i % sheet.cols, row = Math.floor(i / sheet.cols);
    const layers = [{ image: `url("${sheetUrl}")`, size: `${sheet.cols * 100}% auto`, position: `${sheet.cols > 1 ? (col / (sheet.cols - 1)) * 100 : 0}% ${sheet.rows > 1 ? (row / (sheet.rows - 1)) * 100 : 0}%` }];
    if (sharp && sheet.previewWidth) layers.unshift({ image: `url("${previewUrl(index)}")`, size: '100% 100%', position: 'center' });
    el.hidden = false;
    el.style.backgroundImage = layers.map((l) => l.image).join(', ');
    el.style.backgroundSize = layers.map((l) => l.size).join(', ');
    el.style.backgroundPosition = layers.map((l) => l.position).join(', ');
    return true;
  }
  // Fetched ahead so moving on swaps images from the cache: the next slide's preview becomes the current one.
  const preloaded = new Set();
  function preload(n) {
    if (!sheet || !sheet.previewWidth || n < 1 || n > sheet.count || preloaded.has(n)) return;
    preloaded.add(n);
    new Image().src = previewUrl(n);
  }
  function renderThumbs() {
    const cur = $('stage-current'), next = $('stage-next');
    const hasNext = current > 0 && current < (totalPages || sheet?.count || 0);
    cur.classList.toggle('no-thumb', !tile($('thumb-current'), current, true));
    cur.dataset.n = current ? String(current) : '';
    next.classList.toggle('no-thumb', !tile($('thumb-next'), hasNext ? current + 1 : 0, true));
    next.classList.toggle('end', !hasNext);
    next.dataset.n = hasNext ? String(current + 1) : '';
    $('next-label').textContent = hasNext ? 'Next' : current > 0 ? 'End' : 'Next';
    // Click steps left on this slide come first: Next reveals those before the previewed slide.
    const left = hasNext && clickInfo ? Math.max(0, clickInfo.total - clickInfo.at) : 0;
    const badge = $('next-clicks');
    badge.hidden = !left;
    badge.textContent = left ? `+${left} click${left === 1 ? '' : 's'}` : '';
    badge.title = left ? `${left} more click${left === 1 ? '' : 's'} on the current slide first` : '';
    preload(current + 2);
    preload(current - 1);
  }
  async function loadSheet() {
    if (!hasSheet) { renderThumbs(); return; }
    try {
      const res = await fetch(`/d/${encodeURIComponent(slug)}/slides.json?v=${encodeURIComponent(build)}`, { credentials: 'same-origin' });
      if (!res.ok) return;
      sheet = await res.json();
      // Slide boxes take the deck's own shape (a 4:3 PowerPoint, an A4 PDF), so no slide is cropped.
      const ratio = sheet.cellWidth > 0 && sheet.cellHeight > 0 ? sheet.cellWidth / sheet.cellHeight : 0;
      if (ratio > 0.3 && ratio < 4) {
        document.documentElement.style.setProperty('--slide-aspect', `${sheet.cellWidth} / ${sheet.cellHeight}`);
        document.documentElement.style.setProperty('--slide-ratio', ratio.toFixed(4));
      }
      $('goto').hidden = false;
      buildGrid();
      renderThumbs();
      renderLocked();
    } catch { /* no grid, no thumbnails */ }
  }

  // ---- Laser pointer: drag on the current slide -> {t:'pointer'} at <= 20 messages/s --------------------------
  let laserOn = false, laserActive = false, lastPointerAt = 0, pendingPointer = null, pointerTimer = null;
  const stage = $('stage'), stageCurrent = $('stage-current'), laserDot = $('laser-dot'), laserBtn = $('laser');
  function toggleLaser(force) {
    laserOn = typeof force === 'boolean' ? force : !laserOn;
    stage.classList.toggle('laser-on', laserOn);
    laserBtn.setAttribute('aria-pressed', String(laserOn));
    $('laser-hint').hidden = !laserOn;
    if (!laserOn) clearPointer();
    vibrate(8);
  }
  laserBtn.addEventListener('click', () => toggleLaser());
  function pointerPercent(e) {
    const r = stageCurrent.getBoundingClientRect();
    const x = Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100));
    const y = Math.min(100, Math.max(0, ((e.clientY - r.top) / r.height) * 100));
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  }
  function sendPointer(p) {
    const now = Date.now();
    if (now - lastPointerAt >= 50) { lastPointerAt = now; send({ t: 'pointer', x: p.x, y: p.y }); pendingPointer = null; }
    else { pendingPointer = p; if (!pointerTimer) pointerTimer = setTimeout(() => { pointerTimer = null; if (pendingPointer) sendPointer(pendingPointer); }, 50 - (now - lastPointerAt)); }
  }
  function clearPointer() {
    laserActive = false; pendingPointer = null;
    if (pointerTimer) { clearTimeout(pointerTimer); pointerTimer = null; }
    laserDot.hidden = true;
    send({ t: 'pointer', x: null, y: null });
  }
  stageCurrent.addEventListener('pointerdown', (e) => {
    if (!laserOn || e.button > 0) return;
    laserActive = true;
    stageCurrent.setPointerCapture(e.pointerId);
    const p = pointerPercent(e);
    laserDot.hidden = false; laserDot.style.left = p.x + '%'; laserDot.style.top = p.y + '%';
    lastPointerAt = 0; sendPointer(p);
    vibrate(5);
    e.preventDefault();
  });
  stageCurrent.addEventListener('pointermove', (e) => {
    if (!laserActive) return;
    const p = pointerPercent(e);
    laserDot.style.left = p.x + '%'; laserDot.style.top = p.y + '%';
    sendPointer(p);
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((n) => stageCurrent.addEventListener(n, () => { if (laserActive) clearPointer(); }));

  // ---- Layout: which slide is large, remembered per phone. The laser always takes the current one (it is the pad). --
  const LAYOUTS = ['current', 'both', 'next'];
  let layout = store.get('podium-remote-layout', 'next');
  if (!LAYOUTS.includes(layout)) layout = 'next';
  const layoutButtons = [...document.querySelectorAll('#layout-switch button')];
  function applyLayout() {
    stage.dataset.layout = layout;
    layoutButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.layout === layout)));
  }
  function setLayout(value) {
    if (!LAYOUTS.includes(value)) return;
    // Picking a layout means you are done pointing; otherwise the laser would keep the current slide large.
    if (laserOn) toggleLaser(false); else vibrate(8);
    layout = value;
    store.set('podium-remote-layout', layout);
    applyLayout();
  }
  layoutButtons.forEach((b) => b.addEventListener('click', () => setLayout(b.dataset.layout)));
  applyLayout();

  // ---- Speaker notes -------------------------------------------------------------------------------------------
  let notes = null; // [{index,title,note}]
  let titles = []; // index -> title (from notes or text)
  // Titles from older builds may still carry the heading's inline HTML; the remote shows plain text only.
  const plainTitle = (t) => String(t || '').replace(/<[^>]+>/g, '').replace(/&(nbsp|amp|lt|gt|quot);/g, (m, e) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"' }[e])).replace(/\s+/g, ' ').trim();
  async function loadNotes() {
    const sources = [];
    if (hasNotes) sources.push(fetch(`/d/${encodeURIComponent(slug)}/notes.json`, { credentials: 'same-origin', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
    const [n] = await Promise.all(sources);
    if (Array.isArray(n)) {
      notes = n.map((x) => (x && typeof x === 'object' ? { index: x.index, title: plainTitle(x.title), note: x.note } : x));
      $('notes').hidden = false;
      notes.forEach((x) => { if (x && typeof x.index === 'number') titles[x.index] = x.title || ''; });
      if (!totalPages && notes.length) { totalPages = notes.length; totalEl.textContent = String(totalPages); }
      $('agenda').innerHTML = ''; // rebuild with titles
      renderNotes();
      renderThumbs();
      renderAgenda();
    }
  }
  // Minimal, safe markdown: paragraphs, bullet lists, **bold**, *em*, `code`. Everything is text first.
  function renderMarkdown(md) {
    const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|\W)\*([^*]+)\*(?=\W|$)/g, '$1<em>$2</em>');
    const out = [];
    let list = null;
    for (const raw of String(md).split(/\r?\n/)) {
      const line = raw.trim();
      const bullet = /^[-*+]\s+(.*)$/.exec(line);
      if (bullet) { if (!list) { list = []; } list.push(`<li>${inline(bullet[1])}</li>`); continue; }
      if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
      if (line) out.push(`<p>${inline(line)}</p>`);
    }
    if (list) out.push(`<ul>${list.join('')}</ul>`);
    return out.join('');
  }
  function renderNotes() {
    if (!notes) return;
    const cur = notes.find((n) => n.index === current);
    const next = notes.find((n) => n.index === current + 1);
    $('note-current').innerHTML = cur && cur.note ? renderMarkdown(cur.note) : '';
    $('note-next-title').textContent = next ? (next.title ? `${next.index}. ${next.title}` : `Slide ${next.index}`) : 'End of deck';
    $('note-next').innerHTML = next && next.note ? renderMarkdown(next.note).slice(0, 4000) : '';
  }
  // Text size, remembered per browser.
  const SIZES = [0.85, 1, 1.15, 1.3, 1.5];
  let sizeIdx = Math.max(0, Math.min(SIZES.length - 1, store.get('podium-notes-size', 1)));
  function applySize() { document.documentElement.style.setProperty('--notes-size', `${SIZES[sizeIdx]}rem`); store.set('podium-notes-size', sizeIdx); }
  $('notes-smaller').addEventListener('click', () => { sizeIdx = Math.max(0, sizeIdx - 1); applySize(); });
  $('notes-larger').addEventListener('click', () => { sizeIdx = Math.min(SIZES.length - 1, sizeIdx + 1); applySize(); });
  applySize();

  // ---- Agenda strip + pace -------------------------------------------------------------------------------------
  function renderAgenda() {
    const n = totalPages || (sheet && sheet.count) || 0;
    const agenda = $('agenda');
    if (!n || n > 400) { agenda.hidden = true; return; }
    agenda.hidden = false;
    if (agenda.childElementCount !== n) {
      agenda.innerHTML = '';
      for (let i = 1; i <= n; i++) {
        const b = document.createElement('button');
        b.type = 'button'; b.dataset.page = String(i);
        const num = document.createElement('span'); num.className = 'n'; num.textContent = String(i);
        b.append(num, document.createTextNode(titles[i] || ''));
        b.title = titles[i] ? `${i}. ${titles[i]}` : `Slide ${i}`;
        b.addEventListener('click', () => nav('go', { page: i }));
        agenda.appendChild(b);
      }
    }
    for (const b of agenda.children) {
      const p = Number(b.dataset.page);
      b.classList.toggle('current', p === current);
      b.classList.toggle('done', p < current);
    }
    const cur = agenda.querySelector('.current');
    if (cur) cur.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }
  function paceLabel() {
    if (!session || !session.live || !session.clockStartedAt || !session.plannedMinutes || !totalPages || !current) return null;
    const elapsed = Date.now() + clockOffset - new Date(session.clockStartedAt).getTime();
    const expected = 1 + Math.floor((elapsed / (session.plannedMinutes * 60000)) * totalPages);
    const diff = current - Math.min(totalPages, Math.max(1, expected));
    if (Math.abs(diff) <= 1) return { text: 'on pace', cls: '' };
    return diff < 0 ? { text: `${-diff} slides behind`, cls: 'behind' } : { text: `${diff} slides ahead`, cls: 'ahead' };
  }

  // ---- Go-to grid from the slide sheet -------------------------------------------------------------------------
  function buildGrid() {
    const grid = $('goto-grid');
    grid.innerHTML = '';
    for (let i = 0; i < sheet.count; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.page = String(i + 1);
      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      tile(thumb, i + 1);
      const n = document.createElement('span'); n.className = 'n'; n.textContent = String(i + 1);
      b.append(thumb, n);
      b.addEventListener('click', () => { nav('go', { page: i + 1 }); $('goto-dialog').close(); });
      grid.appendChild(b);
    }
    markCurrentInGrid();
  }
  function markCurrentInGrid() {
    document.querySelectorAll('.goto-grid button').forEach((b) => b.classList.toggle('current', Number(b.dataset.page) === current));
  }
  function openGoto() { const d = $('goto-dialog'); if (!d.open) { d.showModal(); d.querySelector('button.current')?.scrollIntoView({ block: 'center' }); } }
  $('goto').addEventListener('click', openGoto);
  $('goto-close').addEventListener('click', () => $('goto-dialog').close());

  // ---- Blackout / message ---------------------------------------------------------------------------------------
  function toggleBlack() {
    const on = $('black').getAttribute('aria-pressed') !== 'true';
    if (send({ t: 'screen', mode: on ? 'black' : 'none' })) { $('black').setAttribute('aria-pressed', String(on)); screenMode = on ? 'black' : 'none'; renderJoinButton(); vibrate(on ? [15, 30, 15] : 10); }
  }
  $('black').addEventListener('click', toggleBlack);
  $('message').addEventListener('click', () => $('message-dialog').showModal());
  $('message-dialog').addEventListener('close', () => {
    const v = $('message-dialog').returnValue;
    if (v === 'show') { const text = $('message-text').value.trim().slice(0, 300); if (text) { send({ t: 'screen', mode: 'message', text }); $('black').setAttribute('aria-pressed', 'false'); screenMode = 'message'; renderJoinButton(); } }
    else if (v === 'clear') { send({ t: 'screen', mode: 'none' }); $('black').setAttribute('aria-pressed', 'false'); screenMode = 'none'; renderJoinButton(); }
  });

  // ---- Join: the room's way in on the projector (QR, code, links), or your own join slide and back again -------
  let joinInfo = null, screenMode = 'none', lastNonJoinPage = 0;
  async function loadJoin() {
    try {
      const res = await fetch(`/d/${encodeURIComponent(slug)}/join.json`, { credentials: 'same-origin', cache: 'no-store' });
      if (res.ok) { joinInfo = await res.json(); renderJoinButton(); }
    } catch { /* offline: the button still raises Podium's join screen */ }
  }
  function joinSlide() { return (joinInfo && joinInfo.joinSlide) || 0; }
  function renderJoinButton() {
    const js = joinSlide();
    $('join').setAttribute('aria-pressed', String(screenMode === 'join' || (js > 0 && current === js)));
    $('join').title = js ? `Your join slide (${js}), and back to where you were` : 'The join screen on the projector: QR, code and links';
  }
  function toggleJoin() {
    const js = joinSlide();
    if (js) { nav('go', { page: current === js ? (lastNonJoinPage || 1) : js }); return; }
    const on = screenMode !== 'join';
    if (send({ t: 'screen', mode: on ? 'join' : 'none' })) {
      screenMode = on ? 'join' : 'none';
      $('black').setAttribute('aria-pressed', 'false');
      renderJoinButton();
      vibrate(on ? [10, 30, 10] : 10);
    }
  }
  $('join').addEventListener('click', toggleJoin);

  // ---- Timer: the deck's shared timer when a deck window is connected, else a persisted local stopwatch -------
  const timerEl = $('timer'), timerToggle = $('timer-toggle'), timerScope = $('timer-scope');
  const fmt = (ms) => { const s = Math.floor(Math.abs(ms) / 1000); return `${ms < 0 ? '-' : ''}${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const fmtLong = (ms) => { const s = Math.floor(Math.abs(ms) / 1000); const h = Math.floor(s / 3600); return `${ms < 0 ? '-' : ''}${h ? h + ':' : ''}${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  let local = store.get(`podium-stopwatch-${slug}`, { startedAt: 0, accumulated: 0 });
  let shared = null; // Slidev-style {status, startedAt, pausedAt}
  const useShared = () => windows > 0 && shared !== null;
  function onSharedTimer(t) { shared = { status: t.status || 'stopped', startedAt: Number(t.startedAt) || 0, pausedAt: Number(t.pausedAt) || 0 }; renderTimer(); renderTimerScope(); }
  function sharedElapsed() {
    if (!shared || shared.status === 'stopped' || !shared.startedAt) return 0;
    return shared.status === 'paused' ? shared.pausedAt - shared.startedAt : Date.now() - shared.startedAt;
  }
  function localElapsed() { return local.accumulated + (local.startedAt ? Date.now() - local.startedAt : 0); }
  function renderTimer() {
    if (useShared()) {
      timerEl.textContent = fmt(sharedElapsed());
      timerEl.className = 'timer ' + (shared.status === 'running' ? 'running' : shared.status === 'paused' ? 'paused' : '');
      timerToggle.textContent = shared.status === 'running' ? '⏸ Timer' : '▶ Timer';
    } else {
      timerEl.textContent = fmt(localElapsed());
      timerEl.className = 'timer ' + (local.startedAt ? 'running' : local.accumulated ? 'paused' : '');
      timerToggle.textContent = local.startedAt ? '⏸ Timer' : '▶ Timer';
    }
  }
  function renderTimerScope() { timerScope.textContent = useShared() ? 'deck' : windows > 0 ? 'deck' : 'phone'; timerScope.title = useShared() || windows > 0 ? 'The timer shown in the presenter view' : 'Local stopwatch (no deck window connected)'; }
  function toggleTimer() {
    if (windows > 0) { if (send({ t: 'timer', op: 'toggle' })) { vibrate(10); if (shared === null) shared = { status: 'stopped', startedAt: 0, pausedAt: 0 }; } return; }
    if (local.startedAt) { local = { startedAt: 0, accumulated: local.accumulated + (Date.now() - local.startedAt) }; }
    else local = { startedAt: Date.now(), accumulated: local.accumulated };
    store.set(`podium-stopwatch-${slug}`, local);
    renderTimer();
  }
  timerToggle.addEventListener('click', toggleTimer);
  $('timer-reset').addEventListener('click', () => {
    if (windows > 0) { send({ t: 'timer', op: 'reset' }); return; }
    local = { startedAt: local.startedAt ? Date.now() : 0, accumulated: 0 };
    store.set(`podium-stopwatch-${slug}`, local);
    renderTimer();
  });
  setInterval(renderTimer, 500);
  renderTimer();

  // ---- Live session: countdown from the server's clock, join code, Go live / Adjust / End (owner) ----------------
  const sessionEl = $('session');
  let session = null;          // { live, id, startedAt, plannedMinutes, joinCode, joinUrl, ... }
  let clockOffset = 0;         // serverTime - Date.now() at fetch, so phones with a wrong clock still count right
  let sessionTick = null;
  let alerted = {};            // haptic milestones already fired for this session
  async function ownerApi(method, path, body) {
    const res = await fetch(path, { method, credentials: 'same-origin', headers: { 'x-podium-request': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    if (!res.ok) { let msg = `HTTP ${res.status}`; try { msg = (await res.json()).error || msg; } catch {} throw new Error(msg); }
    return res.status === 204 ? null : res.json();
  }
  async function loadSession() {
    try {
      const res = await fetch(`/d/${encodeURIComponent(slug)}/session.json`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) { sessionEl.hidden = true; return; }
      applySession(await res.json());
    } catch { /* keep the previous state */ }
  }
  function applySession(s) {
    const wasLive = !!(session && session.live), sameId = session && s && session.id === s.id;
    session = s;
    if (s && s.serverTime) clockOffset = new Date(s.serverTime).getTime() - Date.now();
    if (!sameId) { alerted = {}; loadJoin(); }
    renderSession();
    if (s && s.live && !wasLive && !s.replay) vibrate([20, 40, 20]);
  }
  // Pushed by the server to every presenter socket on start / plan change / end (no polling needed).
  function onSessionMessage(m) {
    if (m.live) { applySession(m); return; }
    const recap = m.recap;
    applySession({ live: false, isOwner, serverTime: m.serverTime });
    if (recap) {
      const mins = Math.max(1, Math.round(recap.durationSeconds / 60));
      showToast(`Session ended · ${mins} min · peak ${recap.peakViewers} watching · ${recap.slidesVisited} slides`, `/decks/${encodeURIComponent(slug)}#sessions`, 'Recap');
      vibrate([30, 60, 30]);
    }
  }
  // The countdown runs from the talk's clock: going live opens the room, the clock starts with the talk (the first
  // step forward, closing the join screen, or Start). Until then: null.
  function remainingMs() {
    if (!session || !session.live || !session.clockStartedAt) return null;
    const elapsed = Date.now() + clockOffset - new Date(session.clockStartedAt).getTime();
    return session.plannedMinutes ? session.plannedMinutes * 60000 - elapsed : -elapsed; // no plan: negative = elapsed
  }
  const clockWaiting = () => !!(session && session.live && !session.clockStartedAt);
  function renderSession() {
    sessionEl.hidden = false;
    sessionEl.innerHTML = '';
    if (!session || !session.live) {
      if (isOwner) {
        const b = el('button', 'small primary', '● Go live'); b.id = 'go-live';
        b.addEventListener('click', () => { $('golive-minutes').value = store.get(`podium-plan-${slug}`, 45); $('golive-dialog').showModal(); });
        const hint = el('span', 'faint', 'countdown + join code for the room');
        sessionEl.append(b, hint);
      } else sessionEl.append(el('span', 'faint', 'Not live'));
      clearInterval(sessionTick); sessionTick = null;
      renderLocked();
      return;
    }
    const top = el('div', 'countdown-row');
    const big = el('div', 'countdown-big'); big.id = 'countdown-big';
    const pace = el('span', 'pace'); pace.id = 'pace'; pace.hidden = true;
    top.append(big, pace);
    const meta = el('div', 'session-meta');
    const left = el('span'); left.id = 'countdown-meta';
    meta.append(left);
    if (clockWaiting()) {
      const startClock = el('button', 'small primary', '▶ Start'); startClock.id = 'clock-start'; startClock.title = 'Start the countdown now';
      startClock.addEventListener('click', () => { if (send({ t: 'clock', op: 'start' })) { startClock.disabled = true; vibrate([10, 30, 10]); } });
      meta.append(startClock);
    }
    if (isOwner) {
      const adjust = el('button', 'small', 'Adjust'); adjust.addEventListener('click', () => { $('plan-minutes').value = session.plannedMinutes || ''; $('plan-dialog').showModal(); });
      const end = el('button', 'small danger', 'End'); end.addEventListener('click', endSession);
      meta.append(adjust, end);
    }
    const join = document.createElement('details'); join.className = 'join';
    const summary = el('summary', '', `Join: ${String(session.joinUrl || '').replace(/^https?:\/\//, '')}`);
    const code = el('div', 'join-code', session.joinCode || '');
    const qr = document.createElement('img'); qr.className = 'join-qr'; qr.alt = 'QR code of the join link'; qr.src = `/d/${encodeURIComponent(slug)}/qr.svg?join=1&v=${encodeURIComponent(session.id || '')}`;
    const actions = el('div', 'row');
    const share = el('button', 'small', 'Share…'); share.addEventListener('click', () => { if (navigator.share) navigator.share({ title: document.title, text: `Follow along: ${session.joinUrl}`, url: session.joinUrl }).catch(() => {}); else copyText(session.joinUrl); });
    const copy = el('button', 'small', 'Copy link'); copy.addEventListener('click', () => copyText(session.joinUrl));
    actions.append(share, copy);
    join.append(summary, code, qr, actions);
    sessionEl.append(top, meta, join);
    tickSession();
    clearInterval(sessionTick); sessionTick = setInterval(tickSession, 1000);
  }
  function tickSession() {
    const big = $('countdown-big'), meta = $('countdown-meta'), pace = $('pace');
    if (!big || !session || !session.live) return;
    if (clockWaiting()) {
      big.textContent = session.plannedMinutes ? fmtLong(session.plannedMinutes * 60000) : fmtLong(0);
      big.className = 'countdown-big waiting';
      meta.textContent = screenMode === 'join' ? 'starts when you close the join screen' : 'starts with the talk: your first step forward';
      pace.hidden = true;
      renderLocked();
      return;
    }
    const r = remainingMs();
    if (session.plannedMinutes) {
      big.textContent = fmtLong(r);
      big.className = 'countdown-big' + (r < 0 ? ' over' : r < session.plannedMinutes * 60000 * 0.15 ? ' warn' : '');
      meta.textContent = r >= 0 ? `left of ${session.plannedMinutes} min` : `over the planned ${session.plannedMinutes} min`;
      hapticMilestones(r);
    } else { big.textContent = fmtLong(-r); big.className = 'countdown-big'; meta.textContent = 'elapsed · no planned length'; }
    const p = paceLabel();
    pace.hidden = !p;
    if (p) { pace.textContent = p.text; pace.className = 'pace ' + p.cls; }
    renderLocked();
  }
  // A short buzz at five minutes and one minute left, a long one at zero, then every five minutes over.
  function hapticMilestones(r) {
    const fire = (key, pattern) => { if (!alerted[key]) { alerted[key] = true; if (document.visibilityState === 'visible') vibrate(pattern); } };
    if (r <= 5 * 60000 && r > 4 * 60000) fire('m5', [40, 60, 40]);
    if (r <= 60000 && r > 0) fire('m1', [60, 60, 60, 60, 60]);
    if (r <= 0 && r > -60000) fire('m0', [250, 100, 250]);
    if (r < 0) { const over = Math.floor(-r / (5 * 60000)); if (over >= 1) fire('over' + over, [120, 80, 120, 80, 120]); }
  }
  async function copyText(text) { try { await navigator.clipboard.writeText(text); flash('Copied'); } catch { flash('Copy failed'); } }
  function flash(text) { setConn(text, 'ok'); setTimeout(() => setConn(socket && socket.readyState === WebSocket.OPEN ? 'connected' : 'disconnected', socket && socket.readyState === WebSocket.OPEN ? 'ok' : 'bad'), 1500); }
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  let toastEl = null;
  function showToast(text, href, linkText) {
    if (toastEl) toastEl.remove();
    toastEl = el('div', 'toast'); toastEl.setAttribute('role', 'status');
    toastEl.append(document.createTextNode(text));
    if (href) { toastEl.append(document.createTextNode(' · ')); const a = el('a', '', linkText || 'Open'); a.href = href; toastEl.append(a); }
    document.body.appendChild(toastEl);
    setTimeout(() => { if (toastEl) { toastEl.remove(); toastEl = null; } }, 12000);
  }
  $('golive-dialog').addEventListener('close', async () => {
    if ($('golive-dialog').returnValue !== 'start') return;
    const minutes = Number($('golive-minutes').value) || null;
    try {
      await ownerApi('POST', `/api/decks/${encodeURIComponent(slug)}/sessions`, { plannedMinutes: minutes, holdDeploys: $('golive-hold').checked, freeze: $('golive-freeze').checked, rehearsal: $('golive-rehearsal').checked, startClock: $('golive-clock').checked });
      if (minutes) store.set(`podium-plan-${slug}`, minutes);
      await loadSession();
      if (session && session.live) { const d = sessionEl.querySelector('details'); if (d) d.open = true; }
    } catch (e) { flash(e.message); }
  });
  $('plan-dialog').addEventListener('close', async () => {
    if ($('plan-dialog').returnValue !== 'set') return;
    const minutes = Number($('plan-minutes').value);
    if (!minutes) return;
    try { await ownerApi('POST', `/api/decks/${encodeURIComponent(slug)}/sessions/plan?minutes=${minutes}`); await loadSession(); } catch (e) { flash(e.message); }
  });
  async function endSession() {
    if (!confirm('End the live session? The join link stops working.')) return;
    try { await ownerApi('POST', `/api/decks/${encodeURIComponent(slug)}/sessions/end?unfreeze=true`); await loadSession(); } catch (e) { flash(e.message); }
  }
  setInterval(loadSession, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') loadSession(); });

  // ---- Audience: reactions totals, question moderation, polls, mute ---------------------------------------------
  const bootAt = Date.now();
  const EMOJI = { clap: '\uD83D\uDC4F', heart: '\u2764\uFE0F', laugh: '\uD83D\uDE02', think: '\uD83E\uDD14', up: '\uD83D\uDC4D', party: '\uD83C\uDF89' };
  const aud = { live: false, muted: false, settings: { reactions: false, questions: false, polls: false }, totals: {}, questions: [], poll: null, polls: [] };
  const audEl = $('audience');
  function renderAudienceTotals() {
    const parts = Object.keys(EMOJI).filter((k) => aud.totals[k]).map((k) => `${EMOJI[k]} ${aud.totals[k]}`);
    $('aud-totals').textContent = parts.length ? parts.join('  ') : (aud.settings.reactions ? 'no reactions yet' : '');
  }
  function renderAudience() {
    const show = aud.live && (aud.settings.reactions || aud.settings.questions || aud.settings.polls);
    audEl.hidden = !show;
    if (!show) return;
    renderAudienceTotals();
    const mute = $('aud-mute');
    mute.hidden = !isOwner;
    mute.setAttribute('aria-pressed', String(aud.muted));
    mute.textContent = aud.muted ? '🔈 Unmute' : '🔇 Mute';
    $('aud-newpoll').hidden = !aud.settings.polls;
    // Poll card (the one in front of the room) + earlier polls to re-view, re-show or reopen.
    const pollEl = $('aud-poll');
    const p = aud.poll;
    pollEl.hidden = !p;
    pollEl.innerHTML = '';
    const pollResults = (poll, container) => {
      const total = poll.options.reduce((s, o) => s + (o.votes || 0), 0);
      poll.options.forEach((o) => {
        const pct = total ? Math.round((o.votes || 0) * 100 / total) : 0;
        const row = el('div', 'aud-option');
        const bar = el('span', 'aud-bar'); bar.style.width = `${pct}%`;
        row.append(bar, el('span', 'aud-olabel', o.text), el('span', 'aud-opct', `${o.votes || 0} · ${pct}%`));
        container.appendChild(row);
      });
      return total;
    };
    const pollActions = (poll) => {
      const acts = el('div', 'row aud-poll-acts');
      const show = el('button', 'small' + (poll.shown ? ' primary' : ''), poll.shown ? 'Hide from screen' : 'Show on screen'); show.title = 'Put the results on the projector'; show.addEventListener('click', () => send({ t: 'poll', op: poll.shown ? 'hide' : 'show', id: poll.id }));
      const toggle = el('button', 'small', poll.open ? 'Close voting' : 'Reopen voting'); toggle.addEventListener('click', () => send({ t: 'poll', op: poll.open ? 'close' : 'open', id: poll.id }));
      const remove = el('button', 'small danger', 'Remove'); remove.addEventListener('click', () => { if (confirm('Remove this poll? Its votes stay in the recap.')) send({ t: 'poll', op: 'remove', id: poll.id }); });
      acts.append(show, toggle, remove);
      return acts;
    };
    if (p) {
      const total = p.options.reduce((s, o) => s + (o.votes || 0), 0);
      const head = el('div', 'aud-poll-head');
      head.append(el('strong', '', p.question), el('span', 'faint', `${total} vote${total === 1 ? '' : 's'}${p.open ? ' · open' : ' · closed'}${p.shown ? ' · on screen' : ''}${p.allowChange ? ' · answers may change' : ' · answers final'}`));
      pollEl.appendChild(head);
      pollResults(p, pollEl);
      pollEl.appendChild(pollActions(p));
    }
    const earlier = (aud.polls || []).filter((x) => !p || x.id !== p.id);
    const history = $('aud-history');
    history.hidden = !earlier.length;
    if (earlier.length) {
      $('aud-history-summary').textContent = `Earlier polls (${earlier.length})`;
      const ul = $('aud-history-list');
      ul.innerHTML = '';
      earlier.forEach((poll) => {
        const li = el('li', 'aud-hpoll');
        const d = document.createElement('details');
        const sum = document.createElement('summary');
        sum.append(el('strong', '', poll.question), el('span', 'faint', ` · ${poll.total} vote${poll.total === 1 ? '' : 's'}${poll.open ? ' · open' : ''} · slide ${poll.slide}`));
        d.appendChild(sum);
        const body = el('div', 'aud-hbody');
        pollResults(poll, body);
        body.appendChild(pollActions(poll));
        d.appendChild(body);
        li.appendChild(d);
        ul.appendChild(li);
      });
    }
    // Questions, pinned first then by upvotes.
    const list = $('aud-questions');
    list.innerHTML = '';
    if (!aud.settings.questions) return;
    const open = aud.questions.filter((q) => !q.answered);
    const done = aud.questions.filter((q) => q.answered);
    if (!open.length && !done.length) { const li = el('li', 'faint', aud.muted ? 'Room muted.' : 'No questions yet.'); list.appendChild(li); return; }
    [...open, ...done].forEach((q) => {
      const li = el('li', 'aud-q' + (q.pinned ? ' pinned' : '') + (q.answered ? ' answered' : ''));
      const top = el('div', 'aud-qtop');
      top.append(el('span', 'aud-up', `▲ ${q.upvotes}`), el('span', 'aud-qtext', q.text));
      const meta = el('div', 'aud-qmeta', `${q.nick ? q.nick + ' · ' : ''}slide ${q.slide}${q.pinned ? ' · on screen' : ''}${q.answered ? ' · answered' : ''}`);
      const acts = el('div', 'row aud-qacts');
      if (!q.answered) {
        const pin = el('button', 'small' + (q.pinned ? ' primary' : ''), q.pinned ? 'Unpin' : 'Show on screen'); pin.addEventListener('click', () => send({ t: 'question', op: q.pinned ? 'unpin' : 'pin', id: q.id }));
        const ans = el('button', 'small', 'Answered'); ans.addEventListener('click', () => send({ t: 'question', op: 'answer', id: q.id }));
        const dis = el('button', 'small', 'Dismiss'); dis.addEventListener('click', () => send({ t: 'question', op: 'dismiss', id: q.id }));
        acts.append(pin, ans, dis);
      } else {
        const back = el('button', 'small', 'Reopen'); back.addEventListener('click', () => send({ t: 'question', op: 'restore', id: q.id }));
        acts.append(back);
      }
      li.append(top, meta, acts);
      list.appendChild(li);
    });
  }
  $('aud-mute').addEventListener('click', async () => {
    try { await ownerApi('POST', `/api/decks/${encodeURIComponent(slug)}/sessions/audience`, { muted: !aud.muted }); vibrate(10); } catch (e) { flash(e.message); }
  });
  // New poll dialog: question + 2-6 options, with presets.
  const pollForm = $('poll-form'), pollOptions = $('poll-options');
  function setPollOptions(values) {
    pollOptions.innerHTML = '';
    for (let i = 0; i < 6; i++) {
      const input = document.createElement('input');
      input.maxLength = 60; input.placeholder = `Option ${i + 1}${i < 2 ? '' : ' (optional)'}`; input.autocomplete = 'off'; input.value = values[i] || '';
      pollOptions.appendChild(input);
    }
  }
  $('aud-newpoll').addEventListener('click', () => { $('poll-question').value = ''; setPollOptions([]); $('poll-allow-change').checked = false; $('poll-dialog').showModal(); });
  pollForm.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
    const preset = b.dataset.preset;
    setPollOptions(preset === 'yesno' ? ['Yes', 'No'] : preset === 'scale' ? ['1', '2', '3', '4', '5'] : ['A', 'B', 'C', 'D']);
  }));
  $('poll-dialog').addEventListener('close', () => {
    if ($('poll-dialog').returnValue !== 'create') return;
    const question = $('poll-question').value.trim().slice(0, 200);
    const options = [...pollOptions.querySelectorAll('input')].map((i) => i.value.trim().slice(0, 60)).filter(Boolean);
    if (question.length < 2 || options.length < 2) { flash('A question and two options, please'); return; }
    if (send({ t: 'poll', op: 'create', question, options, allowChange: $('poll-allow-change').checked })) vibrate([10, 30, 10]);
  });

  // ---- Lock screen -------------------------------------------------------------------------------------------
  const locked = $('locked'), unlockBtn = $('unlock');
  function renderLocked() {
    if (locked.hidden) return;
    const clock = $('locked-clock');
    const r = remainingMs();
    if (clockWaiting()) { clock.textContent = session.plannedMinutes ? fmtLong(session.plannedMinutes * 60000) : fmtLong(0); clock.className = 'locked-clock idle'; }
    else if (r === null) { clock.textContent = fmt(useShared() ? sharedElapsed() : localElapsed()); clock.className = 'locked-clock idle'; }
    else if (session.plannedMinutes) { clock.textContent = fmtLong(r); clock.className = 'locked-clock' + (r < 0 ? ' over' : r < session.plannedMinutes * 60000 * 0.15 ? ' warn' : ''); }
    else { clock.textContent = fmtLong(-r); clock.className = 'locked-clock'; }
    $('locked-pos').textContent = current ? `Slide ${current}${totalPages ? ` of ${totalPages}` : ''}` : '';
    const next = notes && notes.find((n) => n.index === current + 1);
    $('locked-next').textContent = next ? `Next: ${next.title || 'slide ' + next.index}` : current && totalPages && current >= totalPages ? 'Last slide' : '';
    // The next slide itself, for a glance from the lectern (repainted only when it changes; this runs every second).
    const nextIndex = current > 0 && current < (totalPages || sheet?.count || 0) ? current + 1 : 0;
    const thumb = $('locked-thumb'), key = `${nextIndex}:${sheet ? 1 : 0}`;
    if (thumb.dataset.key !== key) { thumb.dataset.key = key; tile(thumb, nextIndex, true); }
  }
  $('lock').addEventListener('click', () => { locked.hidden = false; renderLocked(); vibrate(10); });
  let holdTimer = null;
  const startHold = (e) => { e.preventDefault(); unlockBtn.classList.add('holding'); holdTimer = setTimeout(() => { locked.hidden = true; unlockBtn.classList.remove('holding'); vibrate([10, 30, 10]); }, 700); };
  const cancelHold = () => { unlockBtn.classList.remove('holding'); if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; } };
  unlockBtn.addEventListener('pointerdown', startHold);
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => unlockBtn.addEventListener(n, cancelHold));
  setInterval(renderLocked, 1000);

  // Keep the screen awake while presenting, when the browser allows it.
  let wakeLock = null;
  async function keepAwake() { try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch {} }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
  keepAwake();
  window.addEventListener('pagehide', () => { closed = true; socket?.close(); });
  connect();
  loadNotes();
  loadSheet();
  loadSession();
  renderThumbs();
  renderAgenda();
})();
