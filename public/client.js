// ═══════════════════════════════════════════════════════════════════════════════
// BeatSync Client — Time Anchor Architecture + Host/Listener Join Overlay
//
// Flow:
//  1. User opens page.
//  2. Full-screen "Tap to Tune In" overlay is shown.
//  3. User taps → AudioContext unlocks.
//  4. Socket connects.
//  5. Server assigns role:
//       First connected device = HOST
//       Everyone else = LISTENER
//  6. Host sees controls.
//  7. Listeners only see queue + now playing.
//  8. Everyone hears synced playback.
//  9. Optional WebRTC host-star mesh gives listener fine-correction.
// 10. Remote mid-song joins can use streaming fallback for faster first audio.
// ═══════════════════════════════════════════════════════════════════════════════

// IMPORTANT:
// autoConnect:false means the browser does NOT connect until joinBroadcast()
// is called from the overlay button.
const socket = io({
  autoConnect: false
});

// Expose socket for mesh.js
window.beatSyncSocket = socket;

// ─── Audio globals ────────────────────────────────────────────────────────────
let audioCtx = null;
let masterGain = null;
let remoteVolume = 1;

let activeSource = null;
let driftInterval = null;
let progressInterval = null;

// Streaming fallback globals
let htmlAudio = null;
let htmlAudioDriftInterval = null;
let latestStatePacket = null;

let playingKey = null; // "songId_startTime"
let currentSong = null;
let serverStartTime = null;

let clockOffset = 0;   // serverTime - clientTime, ms
let clockReady = false;

let currentDuration = 0;

// ─── Host / listener state ────────────────────────────────────────────────────
let isHost = false;
let audioUnlocked = false;
let hasJoinedBroadcast = false;
let ntpInterval = null;

// ─── Mesh playback anchors ────────────────────────────────────────────────────
// mesh.js reads these via window.getBeatSyncSnapshot()
let playbackAnchorCtxTime = null;
let playbackAnchorSongId = null;
let playbackAnchorStartTime = null;

// ─── Audio cache ──────────────────────────────────────────────────────────────
const audioCache = new Map(); // songId -> decoded AudioBuffer
window.queue = [];

function ensureAudio() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();

    masterGain = audioCtx.createGain();
    masterGain.gain.value = remoteVolume;
    masterGain.connect(audioCtx.destination);
  }

  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }

  // Required for talkover.js voice routing and music ducking
  window.audioCtx = audioCtx;
  window.masterGain = masterGain;
  window.remoteVolume = remoteVolume;

  return audioCtx;
}

// ─── Join Overlay Logic ───────────────────────────────────────────────────────
// Called by:
// <button onclick="joinBroadcast()">Tap to Tune In</button>
async function joinBroadcast() {
  if (hasJoinedBroadcast) return;

  try {
    hasJoinedBroadcast = true;

    ensureAudio();

    if (audioCtx && audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    audioUnlocked = true;

    const overlay = document.getElementById('join-overlay');
    const app = document.getElementById('main-app');

    if (overlay) overlay.style.display = 'none';
    if (app) app.style.display = '';

    showStatus('info', 'Connecting to broadcast…');

    if (!socket.connected) {
      socket.connect();
    } else {
      socket.emit('requestState');
    }

    console.log('[Join] Broadcast joined, audio unlocked');
  } catch (err) {
    console.error('[Join] Failed:', err);
    hasJoinedBroadcast = false;
    audioUnlocked = false;
    showStatus('error', 'Could not start audio. Please tap again.');
  }
}

// ─── Clock Sync ───────────────────────────────────────────────────────────────
// Instant offset comes from serverNow in state packet.
// NTP calibration refines in the background.
function applyInstantOffset(serverNow) {
  if (clockReady) return;

  clockOffset = serverNow - Date.now();
  clockReady = true;

  console.log(`[Clock] Instant offset: ${clockOffset.toFixed(1)}ms`);
  updateSyncBadge(true);
}

async function ntpCalibrate() {
  if (!socket.connected) return;

  const results = [];

  for (let i = 0; i < 15; i++) {
    if (!socket.connected) return;

    const t0 = Date.now();

    socket.emit('getServerTime');

    await new Promise(resolve => {
      socket.once('serverTime', srvNow => {
        const t1 = Date.now();
        const rtt = t1 - t0;
        const offset = srvNow - (t0 + rtt / 2);

        results.push({ offset, rtt });
        resolve();
      });
    });

    await new Promise(r => setTimeout(r, 15));
  }

  if (!results.length) return;

  results.sort((a, b) => a.rtt - b.rtt);

  const best = results.slice(0, 5);
  const newOffset = best.reduce((sum, r) => sum + r.offset, 0) / best.length;

  if (!clockReady || Math.abs(newOffset - clockOffset) > 1) {
    clockOffset = newOffset;
    clockReady = true;

    console.log(
      `[Clock] NTP refined: ${clockOffset.toFixed(1)}ms RTT=${results[0].rtt.toFixed(0)}ms`
    );
  }

  socket.emit('reportRTT', results[0].rtt);
  updateSyncBadge(true);
}

function startNtpLoop() {
  ntpCalibrate();

  if (!ntpInterval) {
    ntpInterval = setInterval(() => {
      if (socket.connected) ntpCalibrate();
    }, 30_000);
  }
}

// ─── Timing Helpers ───────────────────────────────────────────────────────────
function getServerElapsedSec(srvStartTime, statePacket = null) {
  const nowAsServer = Date.now() + clockOffset;

  if (
    statePacket &&
    typeof statePacket.elapsedMs === 'number' &&
    typeof statePacket.serverNow === 'number'
  ) {
    const transitMs = Math.max(0, nowAsServer - statePacket.serverNow);
    return (statePacket.elapsedMs + transitMs) / 1000;
  }

  return (nowAsServer - srvStartTime) / 1000;
}

// ─── Audio Prefetch ───────────────────────────────────────────────────────────
async function prefetch(song) {
  if (!song?.filename) return null;

  if (audioCache.has(song.id)) {
    return audioCache.get(song.id);
  }

  try {
    ensureAudio();

    const res = await fetch(`/audio/${song.filename}`);

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const buffer = await audioCtx.decodeAudioData(await res.arrayBuffer());

    audioCache.set(song.id, buffer);

    console.log(`[Cache] Stored: ${song.title}`);

    return buffer;
  } catch (err) {
    console.warn(`[Cache] Failed: ${err.message}`);
    return null;
  }
}

function pruneCache(keepIds) {
  for (const id of audioCache.keys()) {
    if (!keepIds.includes(id)) {
      audioCache.delete(id);
    }
  }
}

// ─── Playback Engine ──────────────────────────────────────────────────────────
function stopPlayback() {
  if (activeSource) {
    try {
      activeSource.stop();
    } catch (_) {}

    activeSource = null;
  }

  if (htmlAudio) {
    try {
      htmlAudio.pause();
      htmlAudio.src = '';
      htmlAudio.load();
    } catch (_) {}

    htmlAudio = null;
  }

  if (htmlAudioDriftInterval) {
    clearInterval(htmlAudioDriftInterval);
    htmlAudioDriftInterval = null;
  }

  if (driftInterval) {
    clearInterval(driftInterval);
    driftInterval = null;
  }

  if (progressInterval) {
    clearInterval(progressInterval);
    progressInterval = null;
  }

  playingKey = null;
  currentDuration = 0;

  playbackAnchorCtxTime = null;
  playbackAnchorSongId = null;
  playbackAnchorStartTime = null;

  const bar = document.getElementById('progress-bar');
  if (bar) bar.style.width = '0%';
}

// ─── Streaming Fallback for Remote Mid-Song Joins ─────────────────────────────
// This starts faster on slow/tunneled networks because <audio> streams progressively.
// WebAudio remains the preferred path for LAN/cached/fresh starts.
function playStreamingJoin(song, srvStartTime, statePacket = null, key = null) {
  if (!song?.filename || !srvStartTime) return;
  if (key && playingKey !== key) return;

  console.log('[Streaming] Instant mid-song join mode');

  htmlAudio = new Audio(`/audio/${song.filename}`);
  htmlAudio.preload = 'auto';
  htmlAudio.volume = remoteVolume;

  htmlAudio.addEventListener('loadedmetadata', async () => {
    if (key && playingKey !== key) return;
    if (!htmlAudio) return;

    const elapsedSec = getServerElapsedSec(srvStartTime, statePacket);

    if (elapsedSec >= htmlAudio.duration - 0.25) {
      console.log('[Streaming] Song already almost over');

      if (playingKey === key) {
        playingKey = null;
      }

      return;
    }

    const seekTo = Math.max(
      0,
      Math.min(elapsedSec + 0.25, htmlAudio.duration - 0.25)
    );

    htmlAudio.currentTime = seekTo;

    try {
      await htmlAudio.play();

      currentDuration = song.duration || htmlAudio.duration;

      showStatus('success', `▶ Joined at ${fmtTime(Math.floor(seekTo))}`);
      console.log(`[Streaming] Playing at ${seekTo.toFixed(2)}s`);
    } catch (err) {
      console.error('[Streaming] play failed:', err.message);
      showStatus('error', 'Audio blocked. Tap Tune In again.');
      return;
    }

    if (htmlAudioDriftInterval) {
      clearInterval(htmlAudioDriftInterval);
      htmlAudioDriftInterval = null;
    }

    htmlAudioDriftInterval = setInterval(() => {
      if (!htmlAudio) return;

      const targetSec = getServerElapsedSec(srvStartTime, statePacket);
      const actualSec = htmlAudio.currentTime;
      const driftSec = actualSec - targetSec;

      // Streaming mode tolerates more jitter than WebAudio.
      if (Math.abs(driftSec) > 0.35) {
        htmlAudio.currentTime = Math.max(
          0,
          Math.min(targetSec + 0.15, htmlAudio.duration - 0.25)
        );

        console.log(`[Streaming Drift] hard seek ${driftSec.toFixed(3)}s`);
      } else if (Math.abs(driftSec) > 0.08) {
        htmlAudio.playbackRate = driftSec > 0 ? 0.98 : 1.02;

        setTimeout(() => {
          if (htmlAudio) htmlAudio.playbackRate = 1.0;
        }, 800);
      }
    }, 1000);

    if (progressInterval) {
      clearInterval(progressInterval);
      progressInterval = null;
    }

    progressInterval = setInterval(() => {
      if (!htmlAudio) return;

      const elapsed = Math.max(0, getServerElapsedSec(srvStartTime, statePacket));
      const pct = Math.min(100, (elapsed / (currentDuration || 1)) * 100);

      const bar = document.getElementById('progress-bar');
      if (bar) bar.style.width = `${pct}%`;
    }, 250);
  });

  htmlAudio.addEventListener('error', () => {
    console.error('[Streaming] audio element error');
    showStatus('error', `Could not stream: ${song.title}`);

    if (playingKey === key) {
      playingKey = null;
    }

    if (htmlAudioDriftInterval) {
      clearInterval(htmlAudioDriftInterval);
      htmlAudioDriftInterval = null;
    }

    if (progressInterval) {
      clearInterval(progressInterval);
      progressInterval = null;
    }
  });

  htmlAudio.addEventListener('ended', () => {
    console.log('[Streaming] ended');

    if (playingKey === key) {
      playingKey = null;
    }

    if (htmlAudioDriftInterval) {
      clearInterval(htmlAudioDriftInterval);
      htmlAudioDriftInterval = null;
    }

    if (progressInterval) {
      clearInterval(progressInterval);
      progressInterval = null;
    }

    htmlAudio = null;
  });

  htmlAudio.load();
}

async function play(song, srvStartTime, statePacket = null) {
  if (!song?.filename || !srvStartTime) return;

  // Everyone must tap the join overlay first.
  if (!audioUnlocked) {
    console.log('[Audio] Waiting for user to join broadcast');
    return;
  }

  const key = `${song.id}_${srvStartTime}`;

  if (playingKey === key) {
    return;
  }

  const earlyElapsedSec = getServerElapsedSec(srvStartTime, statePacket);
  const isMidSongJoin = earlyElapsedSec > 3;

  // If joining mid-song and audio is not already decoded,
  // stream immediately instead of waiting for full MP3 decode.
  if (isMidSongJoin && !audioCache.has(song.id)) {
    ensureAudio();

    if (audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume();
      } catch (_) {
        showStatus('info', 'Tap again to enable audio');
        return;
      }
    }

    stopPlayback();
    playingKey = key;

    playStreamingJoin(song, srvStartTime, statePacket, key);

    // Decode in background so future playback can use WebAudio.
    prefetch(song).catch(() => {});

    return;
  }

  ensureAudio();

  if (audioCtx.state === 'suspended') {
    try {
      await audioCtx.resume();
    } catch (_) {
      showStatus('info', 'Tap again to enable audio');
      return;
    }
  }

  stopPlayback();
  playingKey = key;

  // ── Load audio from cache first ───────────────────────────────────────────
  let buffer = audioCache.get(song.id) || null;

  if (!buffer) {
    console.log(`[▶] Fetching /audio/${song.filename}`);

    try {
      const res = await fetch(`/audio/${song.filename}`);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      buffer = await audioCtx.decodeAudioData(await res.arrayBuffer());
      audioCache.set(song.id, buffer);
    } catch (err) {
      console.error('[▶] Load failed:', err.message);
      showStatus('error', `Failed to load: ${song.title}`);

      if (playingKey === key) playingKey = null;

      return;
    }
  } else {
    console.log(`[▶] Cache hit: ${song.title}`);
  }

  // If another song started while decoding, abort.
  if (playingKey !== key) {
    console.log('[▶] Superseded during load, aborting');
    return;
  }

  currentDuration = song.duration || buffer.duration;

  // Calculate elapsed AFTER audio is decoded.
  const serverElapsedSec = getServerElapsedSec(srvStartTime, statePacket);

  if (serverElapsedSec >= buffer.duration - 0.2) {
    console.log('[▶] Song already ended');

    if (playingKey === key) {
      playingKey = null;
    }

    return;
  }

  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(masterGain);
  source.playbackRate.value = 1.0;

  const BUFFER_SEC = 0.08;

  let offsetSec;
  let ctxWhen;

  if (serverElapsedSec <= 0) {
    offsetSec = 0;
    ctxWhen = audioCtx.currentTime + Math.abs(serverElapsedSec);

    console.log(`[▶] Fresh start in ${(-serverElapsedSec * 1000).toFixed(0)}ms`);
  } else {
    offsetSec = Math.max(
      0,
      Math.min(serverElapsedSec + BUFFER_SEC, buffer.duration - 0.1)
    );

    ctxWhen = audioCtx.currentTime + BUFFER_SEC;

    console.log(
      `[▶] WebAudio mid-join at ${serverElapsedSec.toFixed(2)}s → offset ${offsetSec.toFixed(3)}s`
    );

    showStatus('info', `▶ Joined at ${fmtTime(Math.floor(serverElapsedSec))}`);
  }

  source.start(ctxWhen, offsetSec);

  activeSource = source;

  // AudioContext time when buffer position 0 would have played.
  const anchorCtxTime = ctxWhen - offsetSec;

  // Mesh snapshot anchors.
  playbackAnchorCtxTime = anchorCtxTime;
  playbackAnchorSongId = song.id;
  playbackAnchorStartTime = srvStartTime;

  source.onended = () => {
    if (source === activeSource) {
      stopPlayback();
    }
  };

  // ── Drift Correction ─────────────────────────────────────────────────────
  driftInterval = setInterval(() => {
    if (!activeSource) return;

    const targetSec = getServerElapsedSec(srvStartTime, statePacket);
    const actualSec = audioCtx.currentTime - anchorCtxTime;
    const driftMs = (actualSec - targetSec) * 1000;

    if (Math.abs(driftMs) > 3) {
      const correction = 1 + Math.max(-0.02, Math.min(0.02, -driftMs / 2000));

      activeSource.playbackRate.value = correction;

      setTimeout(() => {
        if (activeSource) activeSource.playbackRate.value = 1.0;
      }, 800);

      console.log(`[Drift] ${driftMs.toFixed(1)}ms → rate ${correction.toFixed(4)}`);
    }
  }, 2000);

  // ── Progress Bar ─────────────────────────────────────────────────────────
  progressInterval = setInterval(() => {
    if (!activeSource) return;

    const elapsed = Math.max(0, getServerElapsedSec(srvStartTime, statePacket));
    const pct = Math.min(100, (elapsed / (currentDuration || 1)) * 100);

    const bar = document.getElementById('progress-bar');
    if (bar) bar.style.width = `${pct}%`;
  }, 250);

  const next = window.queue?.[0];
  if (next) prefetch(next).catch(() => {});
}

// ─── Mesh Hooks ───────────────────────────────────────────────────────────────
window.getBeatSyncSnapshot = function () {
  if (
    !activeSource ||
    !audioCtx ||
    !currentSong ||
    !serverStartTime ||
    playbackAnchorCtxTime === null
  ) {
    return null;
  }

  return {
    songId: currentSong.id,
    startTime: serverStartTime,
    positionSec: audioCtx.currentTime - playbackAnchorCtxTime
  };
};

window.onHostMeshPosition = function (sample) {
  // Host does not follow mesh samples.
  if (isHost) return;

  // Mesh correction only applies to WebAudio mode, not streaming fallback.
  if (!activeSource || !audioCtx) return;
  if (!currentSong || sample.songId !== currentSong.id) return;
  if (sample.startTime !== serverStartTime) return;
  if (playbackAnchorCtxTime === null) return;

  const localPosition = audioCtx.currentTime - playbackAnchorCtxTime;
  const diffMs = (localPosition - sample.positionSec) * 1000;

  // Mesh is secondary correction only.
  // Keep threshold higher than primary server correction.
  if (Math.abs(diffMs) < 12) return;

  const correction =
    1 + Math.max(-0.01, Math.min(0.01, -diffMs / 4000));

  activeSource.playbackRate.value = correction;

  setTimeout(() => {
    if (activeSource) {
      activeSource.playbackRate.value = 1.0;
    }
  }, 500);

  console.log(`[Host Mesh] diff=${diffMs.toFixed(1)}ms → rate=${correction.toFixed(4)}`);
};

// ─── Host / Listener UI ───────────────────────────────────────────────────────
function updateHostUI() {
  document.querySelectorAll('.host-only').forEach(el => {
    el.style.display = isHost ? '' : 'none';
  });

  const badge = document.getElementById('role-badge');

  if (badge) {
    badge.textContent = isHost ? '👑 Host' : '🎧 Listener';
    badge.className = isHost ? 'role-badge host' : 'role-badge guest';
  }

  const guestStatus = document.getElementById('guest-status');

  if (guestStatus) {
    if (!isHost && audioUnlocked) {
      guestStatus.innerHTML = `
        <span class="audio-live-badge">🔊 Live — synced to host</span>
      `;
      guestStatus.style.display = '';
    } else {
      guestStatus.innerHTML = '';
      guestStatus.style.display = 'none';
    }
  }

  renderQueue(window.queue);
}

// ─── Socket Events ────────────────────────────────────────────────────────────
socket.on('connect', () => {
  console.log('[Socket] Connected:', socket.id);

  clockReady = false;

  socket.emit('requestState');

  startNtpLoop();
});

socket.on('disconnect', () => {
  clockReady = false;
  updateSyncBadge(false);
});

socket.on('role', ({ isHost: hostStatus }) => {
  const wasHost = isHost;

  isHost = !!hostStatus;

  console.log(`[Role] ${isHost ? 'HOST' : 'LISTENER'}`);

  // If promoted to host, keep audio unlocked.
  if (!wasHost && isHost) {
    audioUnlocked = true;
    ensureAudio();
  }

  updateHostUI();

  if (currentSong && serverStartTime && audioUnlocked) {
    play(currentSong, serverStartTime, latestStatePacket);
  }
});

socket.on('state', (data) => {
  latestStatePacket = data;

  if (data.serverNow) applyInstantOffset(data.serverNow);

  currentSong = data.currentSong;
  serverStartTime = data.startTime;

  if (typeof data.globalVolume === 'number') {
  remoteVolume = data.globalVolume;
  window.remoteVolume = remoteVolume;

  if (masterGain) {
    masterGain.gain.value = remoteVolume;
  }

  if (htmlAudio) {
    htmlAudio.volume = remoteVolume;
  }
}

  window.queue = data.queue || [];

  renderQueue(window.queue);
  renderNowPlaying();

  if (data.hostId !== undefined) {
    const serverSaysHost = data.hostId === socket.id;

    if (serverSaysHost !== isHost) {
      isHost = serverSaysHost;
    }
  }

  updateHostUI();

  if (currentSong && serverStartTime) {
    prefetch(currentSong);
    play(currentSong, serverStartTime, data);

    if (window.queue[0]) {
      prefetch(window.queue[0]);
    }

    pruneCache([currentSong.id, window.queue[0]?.id].filter(Boolean));
  } else {
    stopPlayback();
  }
});

socket.on('queueUpdate', (q) => {
  window.queue = q;
  renderQueue(q);

  if (q[0]) {
    prefetch(q[0]);
  }
});

socket.on('deviceCount', (count) => {
  const el = document.getElementById('device-count');

  if (el) {
    el.textContent = `${count} device${count === 1 ? '' : 's'}`;
  }
});

socket.on('globalVolume', (vol) => {
  remoteVolume = Number(vol);
  window.remoteVolume = remoteVolume;

  if (masterGain) {
    masterGain.gain.value = remoteVolume;
  }

  if (htmlAudio) {
    htmlAudio.volume = remoteVolume;
  }
});

socket.on('status', ({ type, message }) => {
  showStatus(type, message);
});

socket.on('networkQuality', ({ quality, rtt }) => {
  console.log(`[Net] ${quality} ${rtt}ms`);
});

socket.on('skipVotes', v => {
  console.log(`[Vote] ${v.current}/${v.needed}`);
});

socket.on('favoritesUpdate', f => {
  console.log(`[Favs] ${f.length} favorites`);
});

// ─── UI Rendering ─────────────────────────────────────────────────────────────
function renderNowPlaying() {
  const titleEl = document.getElementById('np-title');
  const vinyl = document.getElementById('vinyl');
  const card = document.getElementById('now-playing-card');
  const bar = document.getElementById('progress-bar');

  if (currentSong) {
    titleEl.textContent = currentSong.title;
    vinyl.classList.add('spinning');
    card.classList.add('active');
  } else {
    titleEl.textContent = 'Nothing playing yet';
    vinyl.classList.remove('spinning');
    card.classList.remove('active');

    if (bar) {
      bar.style.width = '0%';
    }
  }
}

function renderQueue(q) {
  const ol = document.getElementById('queue-list');
  const countEl = document.getElementById('queue-count');

  if (!ol || !countEl) return;

  countEl.textContent = q.length ? `(${q.length})` : '';

  if (!q.length) {
    ol.innerHTML = `<li class="queue-empty">${
      isHost ? 'Queue is empty — add a song above' : 'Queue is empty'
    }</li>`;
    return;
  }

  ol.innerHTML = q.map(song => `
    <li class="queue-item" data-id="${esc(song.id)}">
      <span class="queue-title">${esc(song.title)}</span>
      <span class="queue-dur">${fmtTime(song.duration)}</span>

      ${isHost ? `
        <div class="queue-actions">
          <button class="btn-remove" onclick="removeFromQueue('${esc(song.id)}')">✕</button>
        </div>
      ` : ''}
    </li>
  `).join('');
}

function showStatus(type, msg) {
  const bar = document.getElementById('status-bar');

  if (!bar) return;

  bar.textContent = msg;
  bar.className = `status-bar status-${type}`;

  clearTimeout(bar._t);

  bar._t = setTimeout(() => {
    bar.className = 'status-bar hidden';
  }, 5000);
}

function updateSyncBadge(ok) {
  const badge = document.getElementById('sync-badge');

  if (!badge) return;

  badge.textContent = ok ? '✓ Synced' : 'Syncing...';
  badge.className = ok ? 'sync-badge synced' : 'sync-badge';
}

// ─── UI Actions ───────────────────────────────────────────────────────────────
function add() {
  if (!isHost) {
    showStatus('info', 'Only the host can add songs');
    return;
  }

  ensureAudio();

  const input = document.getElementById('url-input');
  const url = input.value.trim();

  if (!url) return;

  socket.emit('addYoutube', url);

  input.value = '';

  showStatus('info', 'Sending to server…');
}

function skip() {
  if (!isHost) {
    showStatus('info', 'Only the host can skip');
    return;
  }

  socket.emit('skip');
}

function removeFromQueue(id) {
  if (!isHost) return;

  socket.emit('removeFromQueue', id);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function fmtTime(s) {
  if (!s) return '';

  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Backwards-compatible helper names
const formatDuration = fmtTime;
const escHtml = esc;