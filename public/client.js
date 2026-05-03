// ═══════════════════════════════════════════════════════════════════════════════
// BeatSync Client — "Time Anchor" Architecture
//
// How it works:
//  1. Server sends serverNow in every state packet
//  2. Client computes clockOffset = serverNow - Date.now() INSTANTLY — no wait
//  3. NTP calibration runs in background and silently refines the offset
//  4. Audio is prefetched speculatively the moment state arrives
//  5. Elapsed position calculated AFTER decode so seek is always accurate
//  6. audioCtx.currentTime (hardware crystal clock) anchors drift correction
// ═══════════════════════════════════════════════════════════════════════════════

const socket = io();

// ─── Audio globals ────────────────────────────────────────────────────────────
let audioCtx        = null;
let masterGain      = null;
let remoteVolume    = 1;
let activeSource    = null;
let driftInterval   = null;
let progressInterval = null;
let playingKey      = null;       // dedup guard: "songId_startTime"
let currentSong     = null;
let serverStartTime = null;
let clockOffset     = 0;          // serverTime - clientTime (ms)
let clockReady      = false;      // true once we have any offset measurement
let currentDuration = 0;

// Speculative audio cache — songId → decoded AudioBuffer
const audioCache = new Map();
window.queue = [];

// ─── Audio context ────────────────────────────────────────────────────────────
function ensureAudio() {
  if (!audioCtx) {
    audioCtx   = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = remoteVolume;
    masterGain.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

// Unlock on any user gesture — required by iOS + Chrome autoplay policy
for (const evt of ['click', 'touchstart', 'keydown', 'pointerdown']) {
  document.addEventListener(evt, () => ensureAudio(), { once: true, passive: true });
}

// ─── Clock sync ───────────────────────────────────────────────────────────────
// Strategy A — INSTANT (no round-trip):
//   Every state packet contains serverNow. We compute clockOffset directly.
//   Good to within ~half-RTT (≈5ms on LAN). Used immediately.
//
// Strategy B — NTP (background, 15 pings):
//   Achieves ±1ms. Runs after first play. Silently replaces Strategy A.

function applyInstantOffset(serverNow) {
  if (clockReady) return;  // NTP already gave us better data — don't overwrite
  clockOffset = serverNow - Date.now();
  clockReady  = true;
  console.log(`[Clock] Instant offset: ${clockOffset.toFixed(1)}ms`);
  updateSyncBadge(true);
}

async function ntpCalibrate() {
  const results = [];
  for (let i = 0; i < 15; i++) {
    const t0 = Date.now();
    socket.emit('getServerTime');
    await new Promise(resolve => {
      socket.once('serverTime', srvNow => {
        const rtt    = Date.now() - t0;
        const offset = srvNow - (t0 + rtt / 2);
        results.push({ offset, rtt });
        resolve();
      });
    });
    await new Promise(r => setTimeout(r, 15));
  }
  results.sort((a, b) => a.rtt - b.rtt);
  const best      = results.slice(0, 5);
  const newOffset = best.reduce((s, r) => s + r.offset, 0) / best.length;

  // Only apply if it would make a noticeable difference
  if (!clockReady || Math.abs(newOffset - clockOffset) > 1) {
    clockOffset = newOffset;
    clockReady  = true;
    console.log(`[Clock] NTP refined: ${clockOffset.toFixed(1)}ms RTT: ${results[0].rtt.toFixed(0)}ms`);
  }
  socket.emit('reportRTT', results[0].rtt);
  updateSyncBadge(true);
}

// ─── Speculative audio prefetch ───────────────────────────────────────────────
// Fetch + decode in parallel with clock sync so audio is ready immediately.
async function prefetch(song) {
  if (!song?.filename) return null;
  if (audioCache.has(song.id)) return audioCache.get(song.id);
  try {
    ensureAudio();
    const res = await fetch(`/audio/${song.filename}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = await audioCtx.decodeAudioData(await res.arrayBuffer());
    audioCache.set(song.id, buf);
    console.log(`[Cache] Stored: ${song.title}`);
    return buf;
  } catch (e) {
    console.warn(`[Cache] Failed: ${e.message}`);
    return null;
  }
}

function pruneCache(keepIds) {
  for (const id of audioCache.keys())
    if (!keepIds.includes(id)) audioCache.delete(id);
}

// ─── Playback engine ──────────────────────────────────────────────────────────
function stopPlayback() {
  if (activeSource) {
    try { activeSource.stop(); } catch (_) {}
    activeSource = null;
  }
  if (driftInterval)    { clearInterval(driftInterval);    driftInterval    = null; }
  if (progressInterval) { clearInterval(progressInterval); progressInterval = null; }
  playingKey      = null;
  currentDuration = 0;
  const bar = document.getElementById('progress-bar');
  if (bar) bar.style.width = '0%';
}

async function play(song, srvStartTime) {
  if (!song?.filename || !srvStartTime) return;

  const key = `${song.id}_${srvStartTime}`;
  if (playingKey === key) return;  // already playing this exact version

  ensureAudio();

  // Handle suspended AudioContext (iOS / Chrome autoplay policy)
  if (audioCtx.state === 'suspended') {
    showStatus('info', '🔇 Tap anywhere to start audio');
    try {
      await audioCtx.resume();
    } catch (_) {
      return;
    }
  }

  stopPlayback();
  playingKey = key;

  // ── Load audio (cache-first — often already decoded from prefetch) ─────────
  let buffer = audioCache.get(song.id) || null;
  if (!buffer) {
    console.log(`[▶] Fetching /audio/${song.filename}`);
    try {
      const res = await fetch(`/audio/${song.filename}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buffer = await audioCtx.decodeAudioData(await res.arrayBuffer());
      audioCache.set(song.id, buffer);
    } catch (e) {
      console.error('[▶] Load failed:', e.message);
      showStatus('error', `Failed to load: ${song.title}`);
      if (playingKey === key) playingKey = null;
      return;
    }
  } else {
    console.log(`[▶] Cache hit: ${song.title}`);
  }

  // Guard: did a newer song take over while we were loading?
  if (playingKey !== key) {
    console.log('[▶] Superseded during load, aborting');
    return;
  }

  currentDuration = song.duration || buffer.duration;

  // ── Timing calculation ───────────────────────────────────────────────────
  // CRITICAL: calculate elapsed AFTER decode, not before.
  // This accounts for all fetch + decode time automatically.
  const serverNowMs      = Date.now() + clockOffset;
  const serverElapsedSec = (serverNowMs - srvStartTime) / 1000;

  if (serverElapsedSec >= buffer.duration - 0.2) {
    console.log('[▶] Song already ended');
    if (playingKey === key) playingKey = null;
    return;
  }

  // ── Schedule playback ────────────────────────────────────────────────────
  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(masterGain);
  source.playbackRate.value = 1.0;

  let offsetSec, ctxWhen;
  const BUFFER_SEC = 0.08;  // 80ms scheduling headroom for source.start()

  if (serverElapsedSec <= 0) {
    // Song hasn't started yet — schedule for its exact future start time
    offsetSec = 0;
    ctxWhen   = audioCtx.currentTime + Math.abs(serverElapsedSec);
    console.log(`[▶] Fresh start in ${(-serverElapsedSec * 1000).toFixed(0)}ms`);
  } else {
    // Mid-song — seek to current position + tiny buffer so scheduling is clean
    offsetSec = Math.min(
      serverElapsedSec + BUFFER_SEC,
      buffer.duration - 0.1
    );
    offsetSec = Math.max(0, offsetSec);
    ctxWhen   = audioCtx.currentTime + BUFFER_SEC;
    console.log(`[▶] Mid-join at ${serverElapsedSec.toFixed(2)}s → offset ${offsetSec.toFixed(3)}s`);
    showStatus('info', `▶ Joined at ${fmtTime(Math.floor(serverElapsedSec))}`);
  }

  source.start(ctxWhen, offsetSec);
  activeSource = source;

  // anchorCtxTime: the audioCtx.currentTime when buffer position 0 would play.
  // This is the sample-accurate reference for all future drift calculations.
  const anchorCtxTime = ctxWhen - offsetSec;

  console.log(`[▶] source.start(${ctxWhen.toFixed(3)}, ${offsetSec.toFixed(3)})`);

  source.onended = () => {
    if (source === activeSource) stopPlayback();
  };

  // ── Drift correction (every 2s) ──────────────────────────────────────────
  // Uses audioCtx.currentTime (hardware crystal clock) — sample accurate.
  // Only nudges playbackRate by ≤2%. Never hard-seeks (causes clicks).
  driftInterval = setInterval(() => {
    if (!activeSource) return;

    const srvNow    = Date.now() + clockOffset;
    const targetSec = (srvNow - srvStartTime) / 1000;           // server says we should be here
    const actualSec = audioCtx.currentTime - anchorCtxTime;      // hardware clock says we are here
    const driftMs   = (actualSec - targetSec) * 1000;

    if (Math.abs(driftMs) > 3) {
      // Scale: 3ms → 0.15%, 20ms → 1%, ≥40ms → 2% (hard cap)
      const correction = 1 + Math.max(-0.02, Math.min(0.02, -driftMs / 2000));
      activeSource.playbackRate.value = correction;
      setTimeout(() => {
        if (activeSource) activeSource.playbackRate.value = 1.0;
      }, 800);
      console.log(`[Drift] ${driftMs.toFixed(1)}ms → rate ${correction.toFixed(4)}`);
    }
  }, 2000);

  // ── Progress bar (250ms refresh) ─────────────────────────────────────────
  progressInterval = setInterval(() => {
    if (!activeSource) return;
    const srvNow  = Date.now() + clockOffset;
    const elapsed = Math.max(0, (srvNow - srvStartTime) / 1000);
    const pct     = Math.min(100, (elapsed / (currentDuration || 1)) * 100);
    const bar     = document.getElementById('progress-bar');
    if (bar) bar.style.width = `${pct}%`;
  }, 250);

  // Prefetch next song while this one plays
  const next = window.queue?.[0];
  if (next) prefetch(next).catch(() => {});
}

// ─── Socket events ────────────────────────────────────────────────────────────
socket.on('connect', () => {
  console.log('[Socket] Connected:', socket.id);
  clockReady = false;

  // Request state immediately — instant offset will be derived from serverNow
  socket.emit('requestState');

  // NTP runs in background — doesn't block playback at all
  ntpCalibrate().then(() => {
    setInterval(ntpCalibrate, 30_000);
  });
});

socket.on('disconnect', () => {
  clockReady = false;
  updateSyncBadge(false);
});

socket.on('state', (data) => {
  // ★ Derive clock offset instantly from serverNow — zero round-trip delay
  if (data.serverNow) applyInstantOffset(data.serverNow);

  currentSong     = data.currentSong;
  serverStartTime = data.startTime;

  if (typeof data.globalVolume === 'number') {
    remoteVolume = data.globalVolume;
    if (masterGain) masterGain.gain.value = remoteVolume;
  }

  window.queue = data.queue || [];
  renderQueue(window.queue);
  renderNowPlaying();

  if (currentSong && serverStartTime) {
    // Kick off prefetch immediately — parallel to everything else
    prefetch(currentSong);
    // Start playing (play() uses cache if prefetch already finished)
    play(currentSong, serverStartTime);
    // Prefetch next song too
    if (window.queue[0]) prefetch(window.queue[0]);
    // Keep cache from growing unbounded
    pruneCache([currentSong.id, window.queue[0]?.id].filter(Boolean));
  } else {
    stopPlayback();
  }
});

socket.on('queueUpdate', (q) => {
  window.queue = q;
  renderQueue(q);
  if (q[0]) prefetch(q[0]);  // always prefetch the next song
});

socket.on('deviceCount', (count) => {
  const el = document.getElementById('device-count');
  if (el) el.textContent = `${count} device${count === 1 ? '' : 's'}`;
});

socket.on('globalVolume', (vol) => {
  remoteVolume = Number(vol);
  if (masterGain) masterGain.gain.value = remoteVolume;
});

socket.on('status', ({ type, message }) => showStatus(type, message));

socket.on('networkQuality', ({ quality, rtt }) => {
  // Drift correction loop handles sync — just log quality here
  console.log(`[Net] ${quality} ${rtt}ms`);
});

socket.on('skipVotes',       v => console.log(`[Vote] ${v.current}/${v.needed}`));
socket.on('favoritesUpdate', f => console.log(`[Favs] ${f.length} favorites`));

// ─── UI rendering ─────────────────────────────────────────────────────────────
function renderNowPlaying() {
  const titleEl = document.getElementById('np-title');
  const vinyl   = document.getElementById('vinyl');
  const card    = document.getElementById('now-playing-card');
  const bar     = document.getElementById('progress-bar');

  if (currentSong) {
    titleEl.textContent = currentSong.title;
    vinyl.classList.add('spinning');
    card.classList.add('active');
  } else {
    titleEl.textContent = 'Nothing playing yet';
    vinyl.classList.remove('spinning');
    card.classList.remove('active');
    if (bar) bar.style.width = '0%';
  }
}

function renderQueue(q) {
  const ol      = document.getElementById('queue-list');
  const countEl = document.getElementById('queue-count');
  if (!ol || !countEl) return;
  countEl.textContent = q.length ? `(${q.length})` : '';
  if (!q.length) {
    ol.innerHTML = '<li class="queue-empty">Queue is empty</li>';
    return;
  }
  ol.innerHTML = q.map(song => `
    <li class="queue-item" data-id="${esc(song.id)}">
      <span class="queue-title">${esc(song.title)}</span>
      <span class="queue-dur">${fmtTime(song.duration)}</span>
      <div class="queue-actions">
        <button class="btn-remove" onclick="removeFromQueue('${esc(song.id)}')">✕</button>
      </div>
    </li>`).join('');
}

function showStatus(type, msg) {
  const bar = document.getElementById('status-bar');
  if (!bar) return;
  bar.textContent = msg;
  bar.className   = `status-bar status-${type}`;
  clearTimeout(bar._t);
  bar._t = setTimeout(() => { bar.className = 'status-bar hidden'; }, 5000);
}

function updateSyncBadge(ok) {
  const b = document.getElementById('sync-badge');
  if (!b) return;
  b.textContent = ok ? '✓ Synced' : 'Syncing...';
  b.className   = ok ? 'sync-badge synced' : 'sync-badge';
}

// ─── UI actions ───────────────────────────────────────────────────────────────
function add() {
  ensureAudio();
  const input = document.getElementById('url-input');
  const url   = input.value.trim();
  if (!url) return;
  socket.emit('addYoutube', url);
  input.value = '';
  showStatus('info', 'Sending to server…');
}

function skip()              { socket.emit('skip'); }
function removeFromQueue(id) { socket.emit('removeFromQueue', id); }

// ─── Helpers ──────────────────────────────────────────────────────────────────
function fmtTime(s) {
  if (!s) return '';
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function esc(s) {
  return String(s)
    .replace(/&/g,  '&amp;')
    .replace(/</g,  '&lt;')
    .replace(/>/g,  '&gt;')
    .replace(/"/g,  '&quot;')
    .replace(/'/g,  '&#39;');
}

// Keep old names working if any HTML calls them
const formatDuration = fmtTime;
const escHtml        = esc;