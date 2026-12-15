// Podium live UI, injected into every served deck next to live.js. Draws everything the room and the presenter see
// inside a deck window: the live pill (follow / browse freely / jump to live), the presenter HUD in the Slidev
// presenter view (watching count, session countdown, join code and QR, go live / end), the blackout and message
// overlay raised from the phone, the join screen (QR, code, link, speaker and resources; Q), the deck's own
// join placeholders (<div data-podium="qr"> and friends, filled live), the laser dot for decks Slidev does not render
// itself, toasts, and the "session has ended" screen. It talks to the deck through the bridge (window.__podium) set up
// by the Slidev addon or by the server-served adapters (bridge.js + pages.js / presenterm.js), so UI changes never
// require a deck rebuild.
(function () {
  'use strict';
  var script = document.currentScript || document.querySelector('script[src*="/_podium/live-ui.js"]');
  if (!script) return;
  var cfg = {
    slug: script.getAttribute('data-slug'),
    build: script.getAttribute('data-build'),
    kind: script.getAttribute('data-kind') || 'slidev',
    external: script.getAttribute('data-external') === '1',
    version: script.getAttribute('data-version') || '',
  };
  if (!cfg.slug) return;
  if (/[?&]print=/.test(location.search) || /\/print(\/|$)/.test(location.pathname)) return;
  if (cfg.kind === 'slidev') {
    // Older builds carry their own pill and blackout inside the addon; stay out of their way until they are rebuilt.
    var addon = Number((document.querySelector('meta[name="podium-addon"]') || {}).content || 0);
    if (!(addon >= 3)) return;
  }

  // ---- DOM scaffolding --------------------------------------------------------------------------------------------
  var html = document.documentElement;
  var link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/_podium/live-ui.css' + (cfg.version ? '?v=' + encodeURIComponent(cfg.version) : '');
  document.head.appendChild(link);
  var ui = el('div', { id: 'podium-ui' });
  var toasts = el('div', { id: 'podium-toasts' });
  ui.appendChild(toasts);
  html.appendChild(ui);
  // Slidev mutes its keyboard shortcuts while a button has focus; a presenter who clicked the HUD must still be able
  // to press the arrow keys, so controls give focus back to the deck once they have done their job.
  ui.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (b && !b.closest('#podium-pop')) setTimeout(function () { if (document.activeElement === b) b.blur(); }, 0);
  });

  function el(tag, attrs, children) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (attrs[k] === null || attrs[k] === undefined || attrs[k] === false) return;
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'class') e.className = attrs[k];
      else if (k === 'hidden') { if (attrs[k]) e.hidden = true; }
      else e.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function toast(text, ms) {
    var t = el('div', { class: 'podium-toast', role: 'status', text: text });
    toasts.appendChild(t);
    setTimeout(function () { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; setTimeout(function () { t.remove(); }, 320); }, ms || 4500);
  }
  function fmtClock(ms) {
    var neg = ms < 0; ms = Math.abs(ms);
    var s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
    var txt = h > 0 ? h + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0') : m + ':' + String(s % 60).padStart(2, '0');
    return (neg ? '+' : '') + txt;
  }
  function fmtMinutes(seconds) { var m = Math.round(seconds / 60); return m < 1 ? '<1 min' : m + ' min'; }

  // ---- Boot once the bridge exists ----------------------------------------------------------------------------
  if (window.__podium && window.__podium.protocol >= 3) start(window.__podium);
  else window.addEventListener('podium:bridge', function onBridge() { window.removeEventListener('podium:bridge', onBridge); start(window.__podium); });

  function start(bridge) {
    var presence = { presenters: 0, viewers: 0, windows: 0, remotes: 0 };
    var presenter = { page: null, clicks: 0 };
    var session = null;          // presenter payload when canSend, {live} for viewers
    var clockOffset = 0;         // serverTime - Date.now()
    var screen = { mode: 'none', text: '' };
    var ended = false;
    var isOwner = false;
    var pill = null, pillDot = null, pillLabel = null, pillBtn = null;
    var hud = null, hudParts = null, pop = null, popKind = null;
    var screenEl = null, laser = null, laserTimer = null;

    var isPresenterView = function () { return bridge.role === 'presenter'; };

    // ---- Live pill ----------------------------------------------------------------------------------------------
    function ensurePill() {
      if (pill) return;
      pillDot = el('span', { class: 'podium-dot podium-pulse' });
      pillLabel = el('span');
      pillBtn = el('button', { type: 'button', class: 'podium-btn' });
      pillBtn.addEventListener('click', function () {
        if (bridge.following) bridge.setFollowing(false);
        else { bridge.setFollowing(true); if (presenter.page) bridge.go(presenter.page, presenter.clicks); }
        render();
      });
      pill = el('div', { id: 'podium-live', role: 'status', 'aria-live': 'polite' }, [pillDot, pillLabel, pillBtn]);
      ui.appendChild(pill);
    }

    function render() {
      if (ended) return;
      var connected = bridge.connected;
      // A presenting window shows the pill only when there is something to show (a session, a room, a phone); the
      // owner looking at their own deck alone sees nothing. Viewers see it whenever a deck window is presenting.
      var live = bridge.canSend
        ? (!!(session && session.live) || presence.viewers > 0 || presence.remotes > 0)
        : presence.windows > 0;
      if (isPresenterView()) { if (pill) pill.hidden = true; renderHud(); return; }
      if (!live && !pill) return;
      ensurePill();
      var blackedOut = bridge.canSend && screen.mode !== 'none';
      if (!live || blackedOut) { pill.hidden = true; return; }
      pill.hidden = false;
      pill.classList.toggle('podium-off', !connected);
      pill.classList.toggle('podium-min', bridge.canSend && !!document.fullscreenElement);
      if (!connected) { pillLabel.textContent = 'Reconnecting…'; pillBtn.hidden = true; return; }
      if (bridge.canSend) {
        pillLabel.textContent = 'Live · ' + presence.viewers + ' watching';
        pillBtn.hidden = true;
        return;
      }
      pillBtn.hidden = false;
      var ahead = bridge.locks && bridge.locks.ahead;
      if (bridge.following) {
        pillLabel.textContent = 'Live · following';
        pillBtn.textContent = 'Browse freely';
      } else {
        var here = bridge.position().page;
        var behind = presenter.page && presenter.page !== here ? ' · presenter on ' + presenter.page : '';
        pillLabel.textContent = 'Live · browsing' + (ahead ? ' back' : '') + behind;
        pillBtn.textContent = 'Jump to live';
      }
    }

    // ---- Presenter HUD (Slidev presenter view) ------------------------------------------------------------------
    function ensureHud() {
      if (hud) return;
      hudParts = {
        dot: el('span', { class: 'podium-dot' }),
        state: el('span'),
        watching: el('span', { class: 'podium-muted' }),
        clock: el('span', { class: 'podium-clock', hidden: true }),
        start: el('button', { type: 'button', class: 'podium-btn', text: 'Start clock', hidden: true, title: 'The countdown starts with your first step forward; start it now instead' }),
        code: el('button', { type: 'button', class: 'podium-code', hidden: true, title: 'Show the join code and QR for the room' }),
        join: el('button', { type: 'button', class: 'podium-btn', text: 'Join screen', hidden: cfg.external, title: 'Show the QR, code and links on the projector (Q)' }),
        golive: el('button', { type: 'button', class: 'podium-btn podium-primary', text: 'Go live', hidden: true }),
        end: el('button', { type: 'button', class: 'podium-btn podium-danger', text: 'End', hidden: true, title: 'End the live session' }),
        remote: el('button', { type: 'button', class: 'podium-btn', text: 'Remote', hidden: cfg.external, title: 'Open the phone remote: scan the QR with your phone' }),
        screen: el('span', { class: 'podium-muted', hidden: true, text: 'Screen black' }),
      };
      hudParts.code.addEventListener('click', function () { togglePop('join'); });
      hudParts.join.addEventListener('click', toggleJoin);
      hudParts.start.addEventListener('click', function () { bridge.send({ t: 'clock', op: 'start' }); hudParts.start.disabled = true; });
      hudParts.golive.addEventListener('click', function () { togglePop('golive'); });
      hudParts.remote.addEventListener('click', function () { togglePop('remote'); });
      hudParts.end.addEventListener('click', endSession);
      hud = el('div', { id: 'podium-hud', role: 'status' }, [hudParts.dot, hudParts.state, el('span', { class: 'podium-sep' }), hudParts.watching, hudParts.clock, hudParts.start, hudParts.screen, hudParts.code, hudParts.join, hudParts.remote, hudParts.golive, hudParts.end]);
      ui.appendChild(hud);
    }
    function renderHud() {
      if (!bridge.canSend) { if (hud) hud.hidden = true; return; }
      if (!isPresenterView()) return;
      ensureHud();
      ensureOwnerInfo();
      hud.hidden = false;
      var live = !!(session && session.live);
      hud.classList.toggle('podium-on', live);
      hudParts.state.textContent = !bridge.connected ? 'Reconnecting…' : live ? 'Live' : 'Not live';
      hudParts.watching.textContent = presence.viewers + ' watching';
      hudParts.clock.hidden = !live;
      hudParts.start.hidden = !(live && !session.clockStartedAt);
      if (hudParts.start.hidden) hudParts.start.disabled = false;
      hudParts.code.hidden = !(live && session.joinCode);
      if (live && session.joinCode) hudParts.code.textContent = session.joinCode;
      var js = joinSlide();
      var joinOn = screen.mode === 'join' || (!!js && bridge.position().page === js);
      hudParts.join.classList.toggle('podium-primary', joinOn);
      hudParts.join.textContent = joinOn ? 'Hide join screen' : 'Join screen';
      hudParts.golive.hidden = live || !isOwner || cfg.external;
      hudParts.end.hidden = !live || !isOwner || cfg.external;
      hudParts.screen.hidden = screen.mode === 'none';
      hudParts.screen.textContent = screen.mode === 'black' ? 'Screen black' : screen.mode === 'message' ? 'Showing message' : screen.mode === 'join' ? 'Join screen on' : '';
      tickClock();
    }
    var ownerChecked = false;
    // Only the owner may start or end sessions (co-presenters see the HUD without those buttons). Looked up once the
    // presenter view is known to be one: at socket "hello" time the router may not have resolved the route yet.
    function ensureOwnerInfo() {
      if (ownerChecked || cfg.external || !bridge.canSend || !isPresenterView()) return;
      ownerChecked = true;
      fetch('/d/' + encodeURIComponent(cfg.slug) + '/session.json', { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (s) { if (s) { isOwner = !!s.isOwner; if (s.serverTime) clockOffset = new Date(s.serverTime).getTime() - Date.now(); } render(); })
        .catch(function () { ownerChecked = false; });
    }
    // The countdown runs from the talk's clock: going live opens the room, the clock waits for the talk to begin.
    function remainingMs() {
      if (!session || !session.live || !session.clockStartedAt) return null;
      var elapsed = Date.now() + clockOffset - new Date(session.clockStartedAt).getTime();
      return session.plannedMinutes ? session.plannedMinutes * 60000 - elapsed : -elapsed;
    }
    function tickClock() {
      if (!hud || hud.hidden || hudParts.clock.hidden) return;
      var planned = session && session.plannedMinutes ? session.plannedMinutes * 60000 : 0;
      if (session && session.live && !session.clockStartedAt) {
        hudParts.clock.textContent = (planned ? fmtClock(planned) + ' \u00B7 ' : '') + 'starts with the talk';
        hudParts.clock.classList.remove('podium-over', 'podium-warn');
        return;
      }
      var ms = remainingMs();
      if (ms === null) { hudParts.clock.textContent = ''; return; }
      hudParts.clock.textContent = fmtClock(ms) + (planned ? ' left' : '');
      hudParts.clock.classList.toggle('podium-over', planned > 0 && ms < 0);
      hudParts.clock.classList.toggle('podium-warn', planned > 0 && ms >= 0 && ms < planned * 0.15);
    }
    setInterval(tickClock, 1000);

    function togglePop(kind) {
      if (pop && popKind === kind) { closePop(); return; }
      closePop();
      popKind = kind;
      pop = el('div', { id: 'podium-pop', role: 'dialog', 'aria-label': kind === 'join' ? 'Join this talk' : kind === 'remote' ? 'Phone remote' : kind === 'audience' ? 'From the room' : 'Go live' });
      if (kind === 'remote' && !cfg.external) {
        var remoteUrl = location.origin + '/d/' + encodeURIComponent(cfg.slug) + '/remote';
        pop.appendChild(el('h3', { text: 'Phone remote' }));
        pop.appendChild(el('img', { class: 'podium-qr', alt: 'QR code of the phone remote', src: '/d/' + encodeURIComponent(cfg.slug) + '/qr.svg?remote=1' }));
        pop.appendChild(el('span', { class: 'podium-url', text: remoteUrl.replace(/^https?:\/\//, '') }));
        pop.appendChild(el('p', { text: 'Scan with your phone. You sign in with GitHub there once; the remote then shows your notes, drives the slides, points the laser and runs the countdown.' }));
        var rrow = el('div', { class: 'podium-row' });
        var rclose = el('button', { type: 'button', class: 'podium-btn', text: 'Close' });
        rclose.addEventListener('click', closePop);
        rrow.append(rclose);
        pop.appendChild(rrow);
      } else if (kind === 'join' && session && session.live) {
        pop.appendChild(el('h3', { text: 'Let the room follow along' }));
        if (!cfg.external) pop.appendChild(el('img', { class: 'podium-qr', alt: 'QR code for ' + (session.joinUrl || 'the join link'), src: '/d/' + encodeURIComponent(cfg.slug) + '/qr.svg?join=1&v=' + encodeURIComponent(session.id || '') }));
        pop.appendChild(el('strong', { class: 'podium-bigcode', text: session.joinCode || '' }));
        if (session.joinUrl) pop.appendChild(el('span', { class: 'podium-url', text: session.joinUrl.replace(/^https?:\/\//, '') }));
        pop.appendChild(el('p', { text: 'Anyone with the code follows your slides while the session is live; it stops working when you end it.' }));
        var row = el('div', { class: 'podium-row' });
        var copy = el('button', { type: 'button', class: 'podium-btn', text: 'Copy link' });
        copy.addEventListener('click', function () { if (navigator.clipboard && session.joinUrl) navigator.clipboard.writeText(session.joinUrl).then(function () { copy.textContent = 'Copied'; }, function () {}); });
        var close = el('button', { type: 'button', class: 'podium-btn', text: 'Close' });
        close.addEventListener('click', closePop);
        row.append(copy, close);
        pop.appendChild(row);
      } else if (kind === 'golive') {
        pop.appendChild(el('h3', { text: 'Go live' }));
        pop.appendChild(el('p', { text: 'Freezes the slides and mints a join code for the room. The countdown starts with the talk: your first step forward, or closing the join screen.' }));
        var minutes = el('input', { type: 'number', min: '1', max: '600', value: String(storedPlan()) });
        var freeze = el('input', { type: 'checkbox' }); freeze.checked = true;
        var hold = el('input', { type: 'checkbox' });
        var rehearsal = el('input', { type: 'checkbox' });
        var clockNow = el('input', { type: 'checkbox' });
        pop.appendChild(el('label', {}, ['Planned length ', minutes, ' minutes']));
        pop.appendChild(el('label', {}, [clockNow, ' Start the countdown now']));
        pop.appendChild(el('label', {}, [freeze, ' Freeze the deck while live']));
        pop.appendChild(el('label', {}, [hold, ' Hold deployments while live']));
        pop.appendChild(el('label', {}, [rehearsal, ' This is a rehearsal']));
        var err = el('p', { class: 'podium-error', hidden: true });
        pop.appendChild(err);
        var row2 = el('div', { class: 'podium-row' });
        var cancel = el('button', { type: 'button', class: 'podium-btn', text: 'Cancel' });
        cancel.addEventListener('click', closePop);
        var startBtn = el('button', { type: 'button', class: 'podium-btn podium-primary', text: 'Start' });
        startBtn.addEventListener('click', function () {
          var mins = Math.max(1, Math.min(600, Number(minutes.value) || 45));
          startBtn.disabled = true;
          ownerApi('POST', '/api/decks/' + encodeURIComponent(cfg.slug) + '/sessions', { plannedMinutes: mins, holdDeploys: hold.checked, freeze: freeze.checked, rehearsal: rehearsal.checked, startClock: clockNow.checked })
            .then(function () { try { localStorage.setItem('podium-plan-' + cfg.slug, String(mins)); } catch (e) { /* private mode */ } closePop(); })
            .catch(function (e) { err.hidden = false; err.textContent = e.message || 'Could not start the session'; startBtn.disabled = false; });
        });
        row2.append(cancel, startBtn);
        pop.appendChild(row2);
        setTimeout(function () { minutes.focus(); minutes.select(); }, 0);
      } else if (kind === 'audience') {
        renderAudiencePop();
      } else { pop = null; popKind = null; return; }
      ui.appendChild(pop);
      document.addEventListener('keydown', escClose);
    }
    function escClose(e) { if (e.key === 'Escape') closePop(); }
    function closePop() {
      if (pop) pop.remove();
      pop = null; popKind = null;
      document.removeEventListener('keydown', escClose);
      var a = document.activeElement;
      if (a && a !== document.body && ui.contains(a) && a.blur) a.blur();
    }
    function storedPlan() { try { return Number(localStorage.getItem('podium-plan-' + cfg.slug)) || 45; } catch (e) { return 45; } }
    function endSession() {
      if (!confirm('End the live session? The join code stops working and the room is told the talk is over.')) return;
      ownerApi('POST', '/api/decks/' + encodeURIComponent(cfg.slug) + '/sessions/end?unfreeze=true').catch(function (e) { toast(e.message || 'Could not end the session'); });
    }
    function ownerApi(method, path, body) {
      return fetch(path, { method: method, credentials: 'same-origin', headers: body ? { 'content-type': 'application/json', 'x-podium-request': '1' } : { 'x-podium-request': '1' }, body: body ? JSON.stringify(body) : undefined })
        .then(function (r) {
          if (r.ok) return r.status === 204 ? null : r.json().catch(function () { return null; });
          return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j && j.error ? j.error : 'Request failed (' + r.status + ')'); });
        });
    }

    // ---- Blackout / message ------------------------------------------------------------------------------------
    function renderScreen() {
      var dark = (screen.mode === 'black' || screen.mode === 'message') && !isPresenterView();
      if (!dark) { if (screenEl) { screenEl.remove(); screenEl = null; } }
      else {
        if (!screenEl) { screenEl = el('div', { id: 'podium-screen', role: 'status', 'aria-live': 'polite' }); ui.appendChild(screenEl); }
        screenEl.textContent = screen.mode === 'message' ? String(screen.text || '').slice(0, 300) : '';
      }
      renderJoin();
      renderImagePlaceholders();
      render();
    }

    // ---- Join screen: the room's way in (QR, code, link), with the talk's title, speaker and resources --------------
    // Content comes from /d/<slug>/join.json: presenters get the code, viewers only what may be handed to the room.
    // Before going live it still renders (the QR leads to the page where the room types a code) with a note, so a
    // rehearsal looks exactly like the talk. Shown on presenting deck windows (the projector), never in the presenter
    // view; the room's phones keep their slides and find the links in their bar instead.
    var joinInfo = null, joinKey = '', joinTimer = null, joinEl = null, lastNonJoinPage = null, imgPh = [];
    var isLive = function () { return !!(session && session.live); };
    var presenting = function () { return bridge.canSend && !isPresenterView(); };
    function sessionKey() { return isLive() ? (session.id || 'live') : 'idle'; }
    function loadJoin(delay) {
      if (cfg.external || ended) return;
      var key = sessionKey() + (bridge.canSend ? ':p' : ':v');
      if (joinKey === key) return;
      joinKey = key;
      clearTimeout(joinTimer);
      joinTimer = setTimeout(function () {
        fetch('/d/' + encodeURIComponent(cfg.slug) + '/join.json', { credentials: 'same-origin', cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            if (!j || joinKey !== key) return;
            joinInfo = j;
            renderJoin(); fillPlaceholders(); renderImagePlaceholders(); renderAudience(); renderHud();
          })
          .catch(function () { if (joinKey === key) joinKey = ''; });
      }, delay || 0);
    }
    function joinSlide() { return joinInfo && joinInfo.joinSlide ? joinInfo.joinSlide : null; }
    // join.json describes one session (or none): until it is reloaded for a new one, the session's own details stand in,
    // so going live shows the new code at once and ending never shows a dead one.
    function joinFresh() { return !!joinInfo && (joinInfo.sessionId || null) === (isLive() ? session.id || null : null); }
    function joinCodeText() { return (joinFresh() && joinInfo.code) || (isLive() && session.joinCode) || '\u00B7\u00B7\u00B7-\u00B7\u00B7\u00B7'; }
    function joinUrlText() { return String((joinFresh() && joinInfo.url) || (isLive() && session.joinUrl) || '').replace(/^https?:\/\//, ''); }
    function joinQrSrc() { return (joinFresh() && joinInfo.qr) || '/d/' + encodeURIComponent(cfg.slug) + '/qr.svg?join=1&v=' + encodeURIComponent(isLive() ? session.id || 'live' : 'idle'); }
    function shortUrl(u) { return String(u || '').replace(/^https?:\/\//, '').replace(/\/$/, ''); }
    /** A link that may wrap after its last slash (host/j/ + CODE) rather than mid-word. */
    function urlParts(u) { var i = u.lastIndexOf('/'); return i > 0 && i < u.length - 1 ? [u.slice(0, i + 1), el('wbr'), u.slice(i + 1)] : [u]; }
    function qrImg(src, alt, cls) { return el('img', { class: cls, src: src, alt: alt || '', decoding: 'async', draggable: 'false' }); }
    function invitation() {
      var a = joinInfo && joinInfo.audience;
      var extras = a ? [a.reactions ? 'react' : null, a.questions ? 'ask questions' : null, a.polls ? 'vote' : null].filter(Boolean) : [];
      if (!extras.length) return 'Scan to follow the slides on your phone.';
      return 'Scan to follow along, ' + (extras.length > 1 ? extras.slice(0, -1).join(', ') + ' and ' + extras[extras.length - 1] : extras[0]) + '.';
    }
    /** The resources, the first three with their own QR on the projector; `limit` keeps a long list off the screen. */
    function linkList(withQr, limit) {
      var all = (joinInfo && joinInfo.resources) || [];
      var shown = limit ? all.slice(0, limit) : all;
      var list = el('ul', { class: 'podium-jlinks' });
      shown.forEach(function (r, i) {
        var li = el('li');
        if (withQr && i < 3 && r.qr) li.appendChild(qrImg(r.qr, 'QR code for ' + r.title, 'podium-jlqr'));
        li.appendChild(el('div', { class: 'podium-jltext' }, [el('strong', { text: r.title }), el('span', { class: 'podium-jlurl', text: shortUrl(r.url) }), r.note ? el('span', { class: 'podium-jlnote', text: r.note }) : null]));
        list.appendChild(li);
      });
      if (shown.length < all.length) list.appendChild(el('li', { class: 'podium-jlmore', text: '+' + (all.length - shown.length) + ' more links on your phone' }));
      return list;
    }
    /** The join block: the whole screen, or (screen = false) what a <div data-podium="join"> in a slide shows. */
    function joinBlock(screenMode) {
      var text = el('div', { class: 'podium-jtext' }, [
        el('div', { class: 'podium-jcode', text: joinCodeText() }),
        el('div', { class: 'podium-jurl' }, urlParts(joinUrlText())),
        el('p', { class: 'podium-jinvite', text: invitation() }),
      ]);
      if (!isLive()) text.appendChild(el('p', { class: 'podium-jnote', role: 'note', text: 'Not live yet: this code starts working when you go live.' }));
      var main = el('div', { class: 'podium-jmain' }, [el('div', { class: 'podium-jqrbox' }, [qrImg(joinQrSrc(), 'QR code to join this talk', 'podium-jqr')]), text]);
      var side = el('div', { class: 'podium-jside' });
      var sp = joinInfo && joinInfo.speaker;
      if (screenMode && sp && sp.name) {
        var who = el('div', { class: 'podium-jspeaker' });
        if (sp.photo) who.appendChild(el('img', { class: 'podium-jphoto', src: sp.photo, alt: '', referrerpolicy: 'no-referrer' }));
        who.appendChild(el('div', {}, [el('strong', { text: sp.name }), sp.tagline ? el('span', { text: sp.tagline }) : null]));
        side.appendChild(who);
      }
      if (joinInfo && joinInfo.resources && joinInfo.resources.length) { side.appendChild(el('h2', { text: 'Links' })); side.appendChild(linkList(screenMode, screenMode ? 5 : 4)); }
      if (joinInfo && joinInfo.talkPage) {
        side.appendChild(el('div', { class: 'podium-jtalk' }, [qrImg(joinInfo.talkPage.qr, 'QR code of the talk page', 'podium-jlqr'),
          el('div', { class: 'podium-jltext' }, [el('strong', { text: 'Slides and links, after the talk too' }), el('span', { class: 'podium-jlurl', text: shortUrl(joinInfo.talkPage.url) })])]));
      }
      var parts = [];
      if (screenMode) parts.push(el('h1', { class: 'podium-jtitle', text: (joinInfo && joinInfo.title) || document.title || '' }));
      parts.push(main);
      if (side.childElementCount) parts.push(side);
      return el('div', { class: 'podium-join ' + (screenMode ? 'podium-join-screen' : 'podium-join-inline') + (side.childElementCount ? ' podium-join-side' : '') }, parts);
    }
    function renderJoin() {
      var show = screen.mode === 'join' && presenting() && !ended;
      if (!show) { if (joinEl) { joinEl.remove(); joinEl = null; } return; }
      if (!joinEl) { joinEl = el('div', { id: 'podium-joinscreen', role: 'dialog', 'aria-label': 'Join this talk' }); ui.appendChild(joinEl); }
      joinEl.textContent = '';
      joinEl.appendChild(joinBlock(true));
    }

    // ---- Join placeholders in the deck's own slides -----------------------------------------------------------
    // <div data-podium="qr|code|url|title|resources|talk-qr|join"> anywhere in a slide: on presenting windows they are
    // filled from join.json (and refilled when the session changes); viewers keep whatever the author wrote inside.
    var PH = { qr: 1, code: 1, url: 1, title: 1, resources: 1, 'talk-qr': 1, join: 1 };
    var phQueued = false;
    function placeholderStamp() { return sessionKey() + ':' + (joinInfo ? (joinInfo.code || '-') + ':' + ((joinInfo.resources || []).length) : 'none'); }
    function fillPlaceholders() {
      phQueued = false;
      if (!bridge.canSend || !joinInfo || ended) return;
      var stamp = placeholderStamp();
      var nodes = document.querySelectorAll('[data-podium]');
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i], kind = n.getAttribute('data-podium');
        if (!PH[kind] || n.getAttribute('data-podium-filled') === stamp || ui.contains(n)) continue;
        n.textContent = '';
        n.classList.add('podium-ph');
        if (kind === 'qr') { n.appendChild(qrImg(joinQrSrc(), 'QR code to join this talk', 'podium-ph-qr')); if (!isLive()) n.appendChild(el('span', { class: 'podium-ph-badge', text: 'not live yet' })); }
        else if (kind === 'code') n.textContent = joinCodeText();
        else if (kind === 'url') n.textContent = joinUrlText();
        else if (kind === 'title') n.textContent = joinInfo.title || '';
        else if (kind === 'resources') n.appendChild(linkList(false));
        else if (kind === 'talk-qr') { if (joinInfo.talkPage) n.appendChild(qrImg(joinInfo.talkPage.qr, 'QR code of the talk page', 'podium-ph-qr')); }
        else n.appendChild(joinBlock(false));
        n.setAttribute('data-podium-filled', stamp);
      }
    }
    function queuePlaceholders() { if (phQueued || !bridge.canSend || !joinInfo) return; phQueued = true; (window.requestAnimationFrame || setTimeout)(fillPlaceholders); }
    // Slides mount and unmount as the deck moves (and as the presenter view previews the next one): fill new ones.
    if (window.MutationObserver) new MutationObserver(function (records) {
      if (!bridge.canSend || !joinInfo) return;
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var a = added[j];
          if (a.nodeType === 1 && !ui.contains(a) && (a.hasAttribute('data-podium') || (a.querySelector && a.querySelector('[data-podium]')))) { queuePlaceholders(); return; }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });

    // ---- Podium's placeholder QR on rendered pages (PowerPoint, PDF): the live one goes on top --------------------
    function renderImagePlaceholders() {
      imgPh.forEach(function (e) { e.remove(); });
      imgPh = [];
      if (cfg.kind !== 'pages' || !presenting() || !joinInfo || !joinInfo.placeholders || !joinInfo.placeholders.length || screen.mode !== 'none' || ended) return;
      var page = bridge.position().page;
      var r = slideRect();
      if (!r || !r.width || !r.height) return;
      joinInfo.placeholders.forEach(function (b) {
        if (b.slide !== page) return;
        var box = el('div', { class: 'podium-phbox', 'aria-hidden': 'true' }, [qrImg(joinQrSrc(), '', 'podium-phbox-qr')]);
        if (!isLive()) box.appendChild(el('span', { class: 'podium-ph-badge' + (b.y + b.h > 0.9 ? ' podium-ph-badge-up' : ''), text: 'not live yet' }));
        box.style.left = (r.left + r.width * b.x) + 'px';
        box.style.top = (r.top + r.height * b.y) + 'px';
        box.style.width = (r.width * b.w) + 'px';
        box.style.height = (r.height * b.h) + 'px';
        ui.appendChild(box);
        imgPh.push(box);
      });
    }
    window.addEventListener('resize', function () { setTimeout(renderImagePlaceholders, 60); });
    document.addEventListener('fullscreenchange', function () { setTimeout(renderImagePlaceholders, 120); });
    // Page images load after the slide changes; place the overlay once the new one has its size.
    document.addEventListener('load', function (e) { if (e.target && e.target.classList && e.target.classList.contains('pp-slide')) renderImagePlaceholders(); }, true);

    // ---- The Join shortcut: Q (for QR) on a presenting window, Join in the HUD and on the remote. Q is free in the
    // browsers, in Slidev and in Vimium (which takes J and K for tabs). With a join slide (marked podium: join, or found
    // by its placeholder QR) it goes there and back; otherwise it raises the join screen.
    function toggleJoin() {
      if (!bridge.canSend) return;
      var js = joinSlide();
      if (js) {
        var here = bridge.position().page;
        bridge.nav('go', here === js ? (lastNonJoinPage && lastNonJoinPage !== js ? lastNonJoinPage : 1) : js);
        return;
      }
      setScreen(screen.mode === 'join' ? 'none' : 'join');
    }
    function setScreen(mode) {
      bridge.send({ t: 'screen', mode: mode });
      // The server relays it to everyone else; this window applies it itself.
      screen = { mode: mode, text: '' };
      renderScreen();
      renderHud();
    }
    function notePage(p) { if (typeof p === 'number' && p >= 1 && p !== joinSlide()) lastNonJoinPage = p; }
    document.addEventListener('keydown', function (e) {
      if (!bridge.canSend || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented) return;
      var t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === 'q' || e.key === 'Q') { e.preventDefault(); toggleJoin(); }
      else if (e.key === 'Escape' && joinEl) setScreen('none');
    });

    // ---- Laser dot for non-Slidev kinds -------------------------------------------------------------------------
    function slideRect() {
      if (cfg.kind === 'pages') { var img = document.querySelector('#podium-pages img.pp-slide'); return img ? img.getBoundingClientRect() : null; }
      if (cfg.kind === 'presenterm') return document.body.getBoundingClientRect();
      return null;
    }
    function renderLaser(x, y) {
      if (cfg.kind === 'slidev') return; // Slidev draws the shared cursor itself
      if (typeof x !== 'number' || typeof y !== 'number') { if (laser) laser.style.opacity = '0'; return; }
      var r = slideRect();
      if (!r) return;
      if (!laser) { laser = el('div', { id: 'podium-laser', 'aria-hidden': 'true' }); ui.appendChild(laser); }
      laser.style.opacity = '1';
      laser.style.left = (r.left + r.width * x / 100) + 'px';
      laser.style.top = (r.top + r.height * y / 100) + 'px';
      clearTimeout(laserTimer);
      laserTimer = setTimeout(function () { if (laser) laser.style.opacity = '0'; }, 8000);
    }

    // ---- Session ended (this viewer's admission died with it) -------------------------------------------------
    function showEnded() {
      if (ended) return;
      ended = true;
      closePop();
      if (pill) pill.hidden = true;
      if (hud) hud.hidden = true;
      if (screenEl) { screenEl.remove(); screenEl = null; }
      ui.appendChild(el('div', { id: 'podium-ended', role: 'alert' }, [
        el('h1', { text: 'This session has ended' }),
        el('p', { text: 'Thanks for following along. The join link no longer opens the slides.' }),
        el('span', { class: 'podium-mark', text: 'Podium' }),
      ]));
    }

    // ---- Audience: reactions, questions, polls --------------------------------------------------------------
    // Viewers get a bar (react / ask / vote), everyone sees floating reactions, the pinned question and shown poll
    // results; the presenter view gets counters and a moderation popover. The server decides what is allowed.
    var EMOJI = { clap: '\uD83D\uDC4F', heart: '\u2764\uFE0F', laugh: '\uD83D\uDE02', think: '\uD83E\uDD14', up: '\uD83D\uDC4D', party: '\uD83C\uDF89' };
    var KINDS = ['clap', 'heart', 'laugh', 'think', 'up', 'party'];
    var aud = { live: false, muted: false, settings: { reactions: false, questions: false, polls: false, floatReactions: false, nicknames: false }, totals: {}, questions: [], poll: null };
    var cid = null, myQuestions = {}, myUpvotes = {}, myVotes = {};
    try {
      cid = localStorage.getItem('podium-cid');
      if (!cid || !/^[A-Za-z0-9_-]{16,40}$/.test(cid)) { cid = Array.from(crypto.getRandomValues(new Uint8Array(20)), function (b) { return 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[b % 62]; }).join(''); localStorage.setItem('podium-cid', cid); }
      myUpvotes = JSON.parse(localStorage.getItem('podium-upvotes-' + cfg.slug) || '{}'); myVotes = JSON.parse(localStorage.getItem('podium-votes-' + cfg.slug) || '{}');
    } catch (e) { cid = cid || 'anon' + Math.random().toString(36).slice(2, 14) + Math.random().toString(36).slice(2, 8); }
    var bar = null, barParts = null, sheet = null, sheetKind = null, banner = null, resultsEl = null, floatCount = 0;
    var canReact = function () { return aud.live && !aud.muted && aud.settings.reactions; };
    var canAsk = function () { return aud.live && !aud.muted && aud.settings.questions; };
    var pollOpen = function () { return aud.live && aud.settings.polls && aud.poll && (aud.poll.open || aud.poll.shown); };
    var isViewer = function () { return !bridge.canSend; };
    var isProjector = function () { return bridge.canSend && !isPresenterView(); };

    function ensureBar() {
      if (bar) return;
      barParts = { reactions: el('div', { class: 'podium-reactions' }), ask: el('button', { type: 'button', class: 'podium-abtn', text: 'Ask' }), poll: el('button', { type: 'button', class: 'podium-abtn podium-poll-chip', text: 'Poll', hidden: true }), links: el('button', { type: 'button', class: 'podium-abtn', text: 'Links', hidden: true }), muted: el('span', { class: 'podium-muted-note', text: 'The presenter has muted the room', hidden: true }) };
      KINDS.forEach(function (k) {
        var b = el('button', { type: 'button', class: 'podium-react', 'aria-label': 'React ' + k, text: EMOJI[k], 'data-kind': k });
        b.addEventListener('click', function () { if (!canReact()) return; sendMsg({ t: 'react', kind: k }); ownPending[k] = (ownPending[k] || 0) + 1; floatEmoji(k, 1, true); b.classList.remove('podium-pop'); void b.offsetWidth; b.classList.add('podium-pop'); });
        barParts.reactions.appendChild(b);
      });
      barParts.ask.addEventListener('click', function () { toggleSheet('ask'); });
      barParts.poll.addEventListener('click', function () { toggleSheet('poll'); });
      barParts.links.addEventListener('click', function () { toggleSheet('links'); });
      bar = el('div', { id: 'podium-audience', role: 'toolbar', 'aria-label': 'Audience' }, [barParts.reactions, barParts.ask, barParts.poll, barParts.links, barParts.muted]);
      ui.appendChild(bar);
    }
    // The talk's resources (and its public page) for the room's phones: tappable, unlike a URL on the projector.
    var hasLinks = function () { return !!(joinInfo && ((joinInfo.resources && joinInfo.resources.length) || joinInfo.talkPage)); };
    function renderAudience() {
      if (ended) return;
      var anyFeature = aud.settings && (aud.settings.reactions || aud.settings.questions || aud.settings.polls);
      var show = isViewer() && aud.live && (anyFeature || hasLinks());
      if (!show) { if (bar) bar.hidden = true; ui.classList.remove('podium-has-bar'); if (sheet) closeSheet(); renderBanner(); renderResults(); return; }
      ensureBar();
      bar.hidden = false;
      ui.classList.add('podium-has-bar');
      barParts.reactions.hidden = !aud.settings.reactions || aud.muted;
      barParts.ask.hidden = !aud.settings.questions || aud.muted;
      barParts.ask.textContent = aud.questions.length ? 'Q&A \u00B7 ' + aud.questions.length : 'Ask';
      barParts.poll.hidden = !pollOpen();
      barParts.poll.textContent = aud.poll && myVotes[aud.poll.id] !== undefined ? 'Poll \u00B7 voted' : 'Poll';
      barParts.poll.classList.toggle('podium-attn', !!(aud.poll && aud.poll.open && myVotes[aud.poll.id] === undefined));
      barParts.links.hidden = !hasLinks();
      barParts.muted.hidden = !aud.muted;
      if (sheet) renderSheet();
      renderBanner();
      renderResults();
    }

    // Bottom sheet for Q&A, the poll and the links.
    function toggleSheet(kind) { if (sheet && sheetKind === kind) { closeSheet(); return; } closeSheet(); sheetKind = kind; sheet = el('div', { id: 'podium-sheet', role: 'dialog', 'aria-label': kind === 'ask' ? 'Questions' : kind === 'links' ? 'Links' : 'Poll' }); ui.appendChild(sheet); ui.classList.add('podium-has-sheet'); renderSheet(); document.addEventListener('keydown', escSheet); }
    function escSheet(e) { if (e.key === 'Escape') closeSheet(); }
    function closeSheet() { if (sheet) sheet.remove(); sheet = null; sheetKind = null; ui.classList.remove('podium-has-sheet'); document.removeEventListener('keydown', escSheet); }
    function renderSheet() {
      if (!sheet) return;
      var draft = sheet.querySelector('textarea') ? sheet.querySelector('textarea').value : '';
      var nickDraft = sheet.querySelector('input') ? sheet.querySelector('input').value : (function () { try { return localStorage.getItem('podium-nick') || ''; } catch (e) { return ''; } })();
      sheet.textContent = '';
      var head = el('div', { class: 'podium-sheet-head' }, [el('strong', { text: sheetKind === 'ask' ? 'Questions' : sheetKind === 'links' ? 'Links' : 'Poll' })]);
      var close = el('button', { type: 'button', class: 'podium-abtn', text: 'Close' }); close.addEventListener('click', closeSheet); head.appendChild(close);
      sheet.appendChild(head);
      if (sheetKind === 'links') {
        var links = el('ul', { class: 'podium-linklist' });
        ((joinInfo && joinInfo.resources) || []).forEach(function (r) {
          links.appendChild(el('li', {}, [el('a', { href: r.url, target: '_blank', rel: 'noopener noreferrer' }, [el('strong', { text: r.title }), el('span', { text: shortUrl(r.url) }), r.note ? el('em', { text: r.note }) : null])]));
        });
        if (joinInfo && joinInfo.talkPage) links.appendChild(el('li', {}, [el('a', { href: joinInfo.talkPage.url, target: '_blank', rel: 'noopener noreferrer' }, [el('strong', { text: 'The talk page' }), el('span', { text: 'slides and links, after the talk too' })])]));
        sheet.appendChild(links);
        return;
      }
      if (sheetKind === 'ask') {
        if (canAsk()) {
          var form = el('form', { class: 'podium-ask' });
          var ta = el('textarea', { maxlength: '280', rows: '2', placeholder: 'Ask the speaker\u2026', 'aria-label': 'Your question' }); ta.value = draft;
          var row = el('div', { class: 'podium-row' });
          var nick = null;
          if (aud.settings.nicknames) { nick = el('input', { type: 'text', maxlength: '24', placeholder: 'Your name (optional)', 'aria-label': 'Your name' }); nick.value = nickDraft; row.appendChild(nick); }
          var send = el('button', { type: 'submit', class: 'podium-abtn podium-primary', text: 'Send' });
          row.appendChild(send);
          form.append(ta, row);
          form.addEventListener('submit', function (e) {
            e.preventDefault();
            var text = ta.value.trim();
            if (text.length < 2) return;
            var msg = { t: 'question', text: text.slice(0, 280) };
            if (nick && nick.value.trim()) { msg.nick = nick.value.trim().slice(0, 24); try { localStorage.setItem('podium-nick', msg.nick); } catch (x) { /* private mode */ } }
            sendMsg(msg);
            ta.value = '';
            send.disabled = true; send.textContent = 'Sent'; setTimeout(function () { send.disabled = false; send.textContent = 'Send'; }, 20000);
            toast('Question sent to the speaker');
          });
          sheet.appendChild(form);
        } else sheet.appendChild(el('p', { class: 'podium-note', text: aud.muted ? 'The presenter has muted the room.' : 'Questions are closed.' }));
        var list = el('ul', { class: 'podium-qlist' });
        if (!aud.questions.length) list.appendChild(el('li', { class: 'podium-note', text: 'No questions yet. Yours could be the first.' }));
        aud.questions.forEach(function (q) {
          var li = el('li', { class: 'podium-q' + (q.pinned ? ' podium-pinned' : '') + (q.answered ? ' podium-answered' : '') });
          var up = el('button', { type: 'button', class: 'podium-up' + (myUpvotes[q.id] ? ' podium-mine' : ''), text: '\u25B2 ' + q.upvotes, 'aria-label': 'Upvote' });
          up.addEventListener('click', function () { if (!canAsk()) return; sendMsg({ t: 'upvote', id: q.id }); myUpvotes[q.id] = !myUpvotes[q.id]; try { localStorage.setItem('podium-upvotes-' + cfg.slug, JSON.stringify(myUpvotes)); } catch (x) { /* private mode */ } up.classList.toggle('podium-mine', !!myUpvotes[q.id]); });
          var body = el('div', { class: 'podium-qbody' }, [el('div', { class: 'podium-qtext', text: q.text }), el('div', { class: 'podium-qmeta', text: (q.nick ? q.nick + ' \u00B7 ' : '') + 'slide ' + q.slide + (q.pinned ? ' \u00B7 on screen' : '') + (q.answered ? ' \u00B7 answered' : '') })]);
          li.append(up, body);
          list.appendChild(li);
        });
        sheet.appendChild(list);
      } else {
        var p = aud.poll;
        if (!p) { sheet.appendChild(el('p', { class: 'podium-note', text: 'No poll right now.' })); return; }
        sheet.appendChild(el('h3', { text: p.question }));
        var reveal = p.options.some(function (o) { return typeof o.votes === 'number'; });
        var total = reveal ? p.options.reduce(function (s, o) { return s + (o.votes || 0); }, 0) : 0;
        var voted = myVotes[p.id] !== undefined;
        // Final answers: tap to pick, then confirm, so a mis-tap on a phone is not the vote. Changeable: one tap votes.
        var finalAnswers = !p.allowChange;
        var canVote = p.open && !aud.muted && !(finalAnswers && voted);
        var opts = el('div', { class: 'podium-options' });
        function castVote(i) { sendMsg({ t: 'vote', poll: p.id, option: i }); myVotes[p.id] = i; try { localStorage.setItem('podium-votes-' + cfg.slug, JSON.stringify(myVotes)); } catch (x) { /* private mode */ } pendingChoice = null; renderSheet(); renderAudience(); }
        p.options.forEach(function (o, i) {
          var mine = myVotes[p.id] === i;
          var picked = finalAnswers && !voted && pendingChoice === i;
          var b = el('button', { type: 'button', class: 'podium-option' + (mine ? ' podium-mine' : '') + (picked ? ' podium-picked' : ''), disabled: canVote ? null : 'true', 'aria-pressed': picked || mine ? 'true' : 'false' });
          var label = el('span', { class: 'podium-olabel', text: o.text });
          b.appendChild(label);
          if (reveal) { var pct = total ? Math.round((o.votes || 0) * 100 / total) : 0; b.appendChild(el('span', { class: 'podium-obar', style: 'width:' + pct + '%' })); b.appendChild(el('span', { class: 'podium-opct', text: pct + '%' })); }
          if (canVote) b.addEventListener('click', function () { if (finalAnswers) { pendingChoice = i; renderSheet(); } else castVote(i); });
          opts.appendChild(b);
        });
        sheet.appendChild(opts);
        if (finalAnswers && canVote && pendingChoice !== null && pendingChoice < p.options.length) {
          var confirmRow = el('div', { class: 'podium-row' });
          var cancel = el('button', { type: 'button', class: 'podium-abtn', text: 'Cancel' }); cancel.addEventListener('click', function () { pendingChoice = null; renderSheet(); });
          var submit = el('button', { type: 'button', class: 'podium-abtn podium-primary', text: 'Vote for \u201C' + p.options[pendingChoice].text + '\u201D' }); submit.addEventListener('click', function () { castVote(pendingChoice); });
          confirmRow.append(cancel, submit);
          sheet.appendChild(confirmRow);
        }
        var note = !p.open ? 'Voting is closed.' + (reveal ? ' ' + total + ' votes.' : '')
          : voted ? (finalAnswers ? 'Thanks, your vote is in. Answers are final for this poll.' : 'Thanks, your vote is in. You can still change it while voting is open.')
          : finalAnswers ? 'Tap an answer, then confirm. Answers are final.' : 'Tap an answer to vote.';
        sheet.appendChild(el('p', { class: 'podium-note', text: note }));
      }
    }
    var pendingChoice = null;

    // Floating reactions over the slide (projector and viewers), never in the presenter view.
    function floatEmoji(kind, n, own) {
      if (isPresenterView()) return;
      if (!own && !aud.settings.floatReactions) return;
      var count = Math.min(n, 6);
      for (var i = 0; i < count; i++) {
        if (floatCount > 40) return;
        floatCount++;
        var e = el('span', { class: 'podium-float', 'aria-hidden': 'true', text: EMOJI[kind] || '\u2728' });
        e.style.left = (62 + Math.random() * 30) + '%';
        e.style.animationDelay = (Math.random() * 400) + 'ms';
        e.style.fontSize = (22 + Math.random() * 14) + 'px';
        ui.appendChild(e);
        setTimeout(function () { e.remove(); floatCount--; }, 3200);
      }
    }
    // Pinned question banner (deck windows and viewers).
    function renderBanner() {
      var pinned = aud.live ? aud.questions.filter(function (q) { return q.pinned; })[0] : null;
      if (!pinned || isPresenterView()) { if (banner) { banner.remove(); banner = null; } return; }
      if (!banner) { banner = el('div', { id: 'podium-banner', role: 'status' }); ui.appendChild(banner); }
      banner.textContent = '';
      banner.append(el('span', { class: 'podium-qmark', text: 'Q' }), el('span', { class: 'podium-btext', text: pinned.text }));
      if (pinned.nick) banner.appendChild(el('span', { class: 'podium-bnick', text: '\u2014 ' + pinned.nick }));
    }
    // Poll results on the projector when the presenter shows them.
    function renderResults() {
      var p = aud.live && aud.poll && aud.poll.shown ? aud.poll : null;
      if (!p || !isProjector()) { if (resultsEl) { resultsEl.remove(); resultsEl = null; } return; }
      if (!resultsEl) { resultsEl = el('div', { id: 'podium-results', role: 'status' }); ui.appendChild(resultsEl); }
      resultsEl.textContent = '';
      var total = p.options.reduce(function (s, o) { return s + (o.votes || 0); }, 0);
      resultsEl.appendChild(el('h2', { text: p.question }));
      p.options.forEach(function (o) {
        var pct = total ? Math.round((o.votes || 0) * 100 / total) : 0;
        resultsEl.appendChild(el('div', { class: 'podium-rrow' }, [el('span', { class: 'podium-rlabel', text: o.text }), el('span', { class: 'podium-rtrack' }, [el('span', { class: 'podium-rbar', style: 'width:' + pct + '%' })]), el('span', { class: 'podium-rpct', text: pct + '%' })]));
      });
      resultsEl.appendChild(el('p', { class: 'podium-rtotal', text: total + (total === 1 ? ' vote' : ' votes') + (p.open ? ' so far' : '') }));
    }
    // Presenter HUD counters + moderation popover.
    function renderHudAudience() {
      if (!hud || !hudParts) return;
      if (!hudParts.audience) {
        hudParts.audience = el('button', { type: 'button', class: 'podium-btn', hidden: true, title: 'Reactions and questions from the room' });
        hudParts.audience.addEventListener('click', function () { togglePop('audience'); });
        hud.insertBefore(hudParts.audience, hudParts.code);
      }
      var total = Object.keys(aud.totals).reduce(function (s, k) { return s + aud.totals[k]; }, 0);
      var open = aud.questions.filter(function (q) { return !q.answered; }).length;
      hudParts.audience.hidden = !(aud.live && (aud.settings.reactions || aud.settings.questions || aud.settings.polls));
      hudParts.audience.textContent = EMOJI.clap + ' ' + total + ' \u00B7 ? ' + open + (aud.poll && aud.poll.open ? ' \u00B7 poll' : '');
      hudParts.audience.classList.toggle('podium-attn', open > 0);
      if (popKind === 'audience') renderAudiencePop();
    }
    function renderAudiencePop() {
      if (!pop) return;
      pop.textContent = '';
      pop.appendChild(el('h3', { text: 'From the room' }));
      var tot = el('div', { class: 'podium-totals' });
      KINDS.forEach(function (k) { if (aud.totals[k]) tot.appendChild(el('span', { text: EMOJI[k] + ' ' + aud.totals[k] })); });
      if (!tot.childElementCount) tot.appendChild(el('span', { class: 'podium-note', text: 'No reactions yet' }));
      pop.appendChild(tot);
      var list = el('ul', { class: 'podium-qlist podium-mod' });
      var open = aud.questions.filter(function (q) { return !q.answered; });
      if (!open.length) list.appendChild(el('li', { class: 'podium-note', text: 'No open questions' }));
      open.slice(0, 6).forEach(function (q) {
        var li = el('li', { class: 'podium-q' + (q.pinned ? ' podium-pinned' : '') });
        var body = el('div', { class: 'podium-qbody' }, [el('div', { class: 'podium-qtext', text: q.text }), el('div', { class: 'podium-qmeta', text: '\u25B2 ' + q.upvotes + (q.nick ? ' \u00B7 ' + q.nick : '') + ' \u00B7 slide ' + q.slide })]);
        var acts = el('div', { class: 'podium-qacts' });
        var pin = el('button', { type: 'button', class: 'podium-abtn', text: q.pinned ? 'Unpin' : 'Show' }); pin.addEventListener('click', function () { sendMsg({ t: 'question', op: q.pinned ? 'unpin' : 'pin', id: q.id }); });
        var done = el('button', { type: 'button', class: 'podium-abtn', text: 'Answered' }); done.addEventListener('click', function () { sendMsg({ t: 'question', op: 'answer', id: q.id }); });
        var drop = el('button', { type: 'button', class: 'podium-abtn', text: 'Dismiss' }); drop.addEventListener('click', function () { sendMsg({ t: 'question', op: 'dismiss', id: q.id }); });
        acts.append(pin, done, drop);
        body.appendChild(acts);
        li.appendChild(body);
        list.appendChild(li);
      });
      pop.appendChild(list);
      pop.appendChild(el('p', { class: 'podium-note', text: 'Polls, muting and the full list are on the phone remote.' }));
      var row = el('div', { class: 'podium-row' });
      var close = el('button', { type: 'button', class: 'podium-btn', text: 'Close' }); close.addEventListener('click', closePop);
      row.appendChild(close);
      pop.appendChild(row);
    }
    // Viewers talk through the bridge's raw send (bridge.js; Slidev addon >= 3.1); older addon builds cannot react until rebuilt.
    function sendMsg(message) { if (typeof bridge.sendRaw === 'function') bridge.sendRaw(message); else if (bridge.canSend) bridge.send(message); }
    var ownPending = {};
    var bootAt = Date.now();

    bridge.on('audience', function (m) {
      aud.live = !!m.live; aud.muted = !!m.muted; aud.settings = m.settings || aud.settings;
      if (!aud.live) { aud.questions = []; aud.poll = null; aud.totals = {}; }
      // The room's phones learn the links once the talk is live; spread over a few seconds, a whole room arrives at once.
      if (aud.live && isViewer()) loadJoin(Math.round(Math.random() * 2500));
      renderAudience(); renderHudAudience();
    });
    bridge.on('reactions', function (m) {
      aud.totals = m.totals || aud.totals;
      if (m.counts) Object.keys(m.counts).forEach(function (k) { var n = m.counts[k] - (ownPending[k] || 0); ownPending[k] = 0; if (n > 0) floatEmoji(k, n, false); });
      renderHudAudience();
    });
    bridge.on('questions', function (m) {
      var before = aud.questions.length;
      aud.questions = Array.isArray(m.items) ? m.items : [];
      if (isPresenterView() && aud.questions.length > before && Date.now() - bootAt > 3000) toast('New question from the room', 3000);
      renderAudience(); renderHudAudience();
    });
    bridge.on('poll', function (m) {
      var hadOpen = aud.poll && aud.poll.open;
      if (!m.poll || !aud.poll || m.poll.id !== aud.poll.id) pendingChoice = null; // a different poll: forget a half-made choice
      aud.poll = m.poll || null;
      if (isViewer() && aud.poll && aud.poll.open && !hadOpen && myVotes[aud.poll.id] === undefined) { toggleSheet('poll'); if (navigator.vibrate) try { navigator.vibrate(20); } catch (e) { /* unsupported */ } }
      renderAudience(); renderHudAudience();
    });

    // ---- Wire the bridge ---------------------------------------------------------------------------------------
    bridge.on('hello', function (m) {
      presence = { presenters: m.presenters || 0, viewers: m.viewers || 0, windows: m.windows || 0, remotes: m.remotes || 0 };
      if (!bridge.canSend && cid) sendMsg({ t: 'hi', cid: cid });
      if (bridge.canSend) loadJoin();
      render();
    });
    bridge.on('presence', function (m) {
      presence = { presenters: m.presenters || 0, viewers: m.viewers || 0, windows: m.windows || 0, remotes: m.remotes || 0 };
      render();
    });
    bridge.on('info', function (m) { if (typeof m.page === 'number') { presenter.page = m.page; presenter.clicks = Number(m.clicks) || 0; notePage(m.page); render(); } });
    bridge.on('state', function (m) {
      if (m.state && typeof m.state.page === 'number' && m.channel !== 'podium - pointer') { presenter.page = m.state.page; presenter.clicks = Number(m.state.clicks) || 0; notePage(m.state.page); render(); }
    });
    bridge.on('screen', function (m) { screen = { mode: m.mode || 'none', text: m.text || '' }; renderScreen(); renderHud(); });
    bridge.on('pointer', function (m) { renderLaser(m.x, m.y); });
    bridge.on('session', function (m) {
      var was = session && session.live;
      session = m;
      if (m.serverTime) clockOffset = new Date(m.serverTime).getTime() - Date.now();
      // Replayed on join (the session was already running): no transition, nothing to announce.
      if (m.live && !was && !m.replay && bridge.canSend) toast('Live session started' + (m.joinCode ? ' · join code ' + m.joinCode : ''));
      if (!m.live && was) {
        if (bridge.canSend) {
          var r = m.recap;
          toast('Session ended' + (r ? ' · ' + fmtMinutes(r.durationSeconds) + ' · peak ' + r.peakViewers + ' watching' : ''), 7000);
          if (popKind === 'join') closePop();
        } else toast('The live session has ended.', 6000);
      }
      // A new session (or none any more) means a new code: the join screen and the placeholders follow.
      if (bridge.canSend) loadJoin();
      renderJoin(); fillPlaceholders(); renderImagePlaceholders();
      render();
    });
    bridge.on('position', function (p) { if (p) notePage(p.page); renderImagePlaceholders(); render(); });
    bridge.on('locked', function (m) {
      toast(m.reason === 'presenter' ? 'The presenter view is for presenters.' : 'You can look back, but not ahead of the presenter while the talk is live.', 3500);
    });
    bridge.on('role', function () { if (pill) pill.hidden = true; if (hud) hud.hidden = true; renderScreen(); render(); });
    bridge.on('open', function () { render(); });
    bridge.on('close', function (m) {
      if (m.code === 4410) { showEnded(); return; }
      render();
    });
    document.addEventListener('fullscreenchange', render);
    render();
  }
})();
