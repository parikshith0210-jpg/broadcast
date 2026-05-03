const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const YTDlpWrap = require('yt-dlp-wrap').default;

// ─── yt-dlp Resolution ───────────────────────────────────────────────────────
function findExecutable(name) {
  try {
    const cmd = process.platform === 'win32' ? `where ${name}` : `command -v ${name}`;
    const result = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    return result.split(/\r?\n/)[0] || null;
  } catch { return null; }
}

function resolveYtDlpRunner() {
  const direct = findExecutable('yt-dlp') || findExecutable('yt_dlp');
  if (direct) return { binary: direct, prefixArgs: [], source: 'binary' };
  const python = findExecutable('python') || findExecutable('python3') || findExecutable('py');
  if (python) {
    const base = path.basename(python).toLowerCase();
    const isPyLauncher = base === 'py' || base === 'py.exe';
    const prefixArgs = isPyLauncher ? ['-3', '-m', 'yt_dlp'] : ['-m', 'yt_dlp'];
    return { binary: python, prefixArgs, source: 'python-module' };
  }
  return null;
}

function getYtDlpUnavailableMessage() {
  return [
    'yt-dlp is not available.',
    process.platform === 'win32'
      ? 'Install it with: `py -3 -m pip install -U yt-dlp` or install the standalone `yt-dlp.exe` and add it to PATH.'
      : 'Install it with your package manager or `python3 -m pip install -U yt-dlp`.'
  ].join(' ');
}

function verifyYtDlpRunner(runner) {
  if (!runner) return { ready: false, message: getYtDlpUnavailableMessage() };
  try {
    execSync(`"${runner.binary}" ${[...runner.prefixArgs, '--version'].join(' ')}`, {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ready: true, message: '' };
  } catch (err) {
    const stderr = err?.stderr?.toString().trim();
    const stdout = err?.stdout?.toString().trim();
    const details = stderr || stdout || err.message;
    return { ready: false, message: `${getYtDlpUnavailableMessage()} Details: ${details}` };
  }
}

const ytDlpRunner = resolveYtDlpRunner();
const ytDlpStatus = verifyYtDlpRunner(ytDlpRunner);
if (!ytDlpStatus.ready) console.warn(`\n[Startup] ${ytDlpStatus.message}`);

const ytDlp = ytDlpRunner ? new YTDlpWrap(ytDlpRunner.binary) : null;

function ytDlpArgs(args) {
  if (!ytDlpRunner) return args;
  return [...ytDlpRunner.prefixArgs, ...args];
}

// ─── Express + Socket.io ─────────────────────────────────────────────────────
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));
app.use('/audio', express.static(path.join(__dirname, 'audio')));

const audioDir = path.join(__dirname, 'audio');
if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });

// ─── Persistence Helpers ─────────────────────────────────────────────────────
const queueFile    = path.join(__dirname, 'queue.json');
const historyFile  = path.join(__dirname, 'history.json');
const favoritesFile= path.join(__dirname, 'favorites.json');
const statsFile    = path.join(__dirname, 'song-stats.json');
const ratingsFile  = path.join(__dirname, 'ratings.json');

function loadQueue() {
  if (!fs.existsSync(queueFile)) return [];
  try { return JSON.parse(fs.readFileSync(queueFile, 'utf8')) || []; }
  catch (err) { console.warn('[Queue] Failed to parse queue.json:', err.message); return []; }
}

function saveQueue()     { fs.writeFileSync(queueFile,     JSON.stringify(queue, null, 2)); }
function saveFavorites() { fs.writeFileSync(favoritesFile, JSON.stringify([...favorites])); }
function saveHistory()   { fs.writeFileSync(historyFile,   JSON.stringify(history.slice(0, 100))); }
function saveStats()     { fs.writeFileSync(statsFile,     JSON.stringify([...songStats])); }
function saveRatings()   { fs.writeFileSync(ratingsFile,   JSON.stringify([...songRatings])); }

function getSongAudioPath(song) {
  if (!song || typeof song.filename !== 'string' || !song.filename.trim()) return null;
  return path.join(audioDir, song.filename);
}

function hasAudioFile(song) {
  const p = getSongAudioPath(song);
  return Boolean(p && fs.existsSync(p));
}

function sanitizeQueueEntries(entries, context = 'Queue') {
  const valid = [], removed = [];
  for (const song of Array.isArray(entries) ? entries : []) {
    if (hasAudioFile(song)) { valid.push(song); } else { removed.push(song); }
  }
  if (removed.length > 0) {
    const names = removed.map(s => s?.title || s?.filename || s?.id || 'unknown').join(', ');
    console.warn(`[${context}] Removed ${removed.length} missing: ${names}`);
  }
  return { valid, removed };
}

// ─── Global State ─────────────────────────────────────────────────────────────
let queue = loadQueue();
const initialCheck = sanitizeQueueEntries(queue, 'Startup');
queue = initialCheck.valid;
if (initialCheck.removed.length > 0) saveQueue();

let currentSong      = null;
let startTime        = null;   // server unix ms when the song started playing
let autoAdvanceTimer = null;
let devices          = new Set();
let syncAnchorId     = null;
let globalVolume     = 1.0;
let downloadJobs     = [];
let isDownloading    = false;

let skipVotes = new Map();
const votesNeededToSkip = () => Math.ceil(devices.size / 2);

let history = [];
try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch {}

let favorites = new Set();
try { favorites = new Set(JSON.parse(fs.readFileSync(favoritesFile, 'utf8'))); } catch {}

let songStats = new Map();
try { songStats = new Map(JSON.parse(fs.readFileSync(statsFile, 'utf8'))); } catch {}

let songRatings = new Map();
try { songRatings = new Map(JSON.parse(fs.readFileSync(ratingsFile, 'utf8'))); } catch {}

let networkMetrics = { avgRTT: 0, jitter: 0, samples: [] };

// ─── State Packet ─────────────────────────────────────────────────────────────
// ★ KEY CHANGE: serverNow is included in every packet.
//   The client uses serverNow to compute clockOffset INSTANTLY
//   from this single packet — no calibration round-trip needed before first play.
//   elapsedMs tells the client exactly how far into the song we are right now.
function buildStatePayload() {
  const now = Date.now();
  return {
    queue,
    currentSong,
    startTime,
    serverNow:  now,                                                    // ← instant clock sync
    elapsedMs:  (currentSong && startTime) ? Math.max(0, now - startTime) : 0,  // ← exact position
    globalVolume,
    favorites:  [...favorites]
  };
}

function broadcastState() {
  io.emit('state', buildStatePayload());
}

// ─── Sync roles ───────────────────────────────────────────────────────────────
function getCurrentSyncAnchorId() {
  if (syncAnchorId && devices.has(syncAnchorId)) return syncAnchorId;
  syncAnchorId = devices.values().next().value || null;
  return syncAnchorId;
}

function emitSyncRoles(targetSocket = null) {
  const anchorId = getCurrentSyncAnchorId();
  if (targetSocket) {
    targetSocket.emit('syncRole', {
      anchorDeviceId: anchorId,
      role: targetSocket.id === anchorId ? 'anchor' : 'peer'
    });
    return;
  }
  for (const socket of io.sockets.sockets.values()) {
    socket.emit('syncRole', {
      anchorDeviceId: anchorId,
      role: socket.id === anchorId ? 'anchor' : 'peer'
    });
  }
}

// ─── Network quality broadcast every 10s ─────────────────────────────────────
setInterval(() => {
  const avg = networkMetrics.avgRTT;
  const quality = avg > 100 ? 'POOR' : avg > 50 ? 'FAIR' : 'GOOD';
  io.emit('networkQuality', {
    quality,
    rtt:    avg.toFixed(1),
    jitter: networkMetrics.jitter.toFixed(1)
  });
}, 10_000);

// ─── WebSocket Handlers ───────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[+] Device connected: ${socket.id}`);

  devices.add(socket.id);
  getCurrentSyncAnchorId();
  io.emit('deviceCount', devices.size);
  emitSyncRoles();

  // ★ Send state immediately. buildStatePayload() includes serverNow so the
  //   client derives its clock offset from this single packet instantly.
  socket.emit('state', buildStatePayload());

  socket.on('getServerTime', () => socket.emit('serverTime', Date.now()));
  socket.on('requestState',  () => socket.emit('state', buildStatePayload()));

  // ── YouTube add ──────────────────────────────────────────────────────────
  socket.on('addYoutube', async (url) => {
    console.log(`[YouTube] Adding: ${url}`);
    if (!ytDlpStatus.ready || !ytDlp) {
      socket.emit('status', { type: 'error', message: ytDlpStatus.message });
      return;
    }
    socket.emit('status', { type: 'info', message: `Fetching metadata for: ${url}` });
    try {
      const info  = await ytDlp.execPromise(ytDlpArgs([url, '--flat-playlist', '-j']));
      const lines = info.trim().split('\n').filter(Boolean);
      socket.emit('status', { type: 'info', message: `Found ${lines.length} track(s). Queuing downloads...` });

      for (const line of lines) {
        let data;
        try { data = JSON.parse(line); } catch { continue; }

        const videoId  = data.id;
        const videoUrl = data.url || data.webpage_url || `https://www.youtube.com/watch?v=${videoId}`;
        const filename = `${videoId}.mp3`;
        const outputPath = path.join(audioDir, filename);

        if (queue.some(s => s.id === videoId) || currentSong?.id === videoId) {
          socket.emit('status', { type: 'info', message: `Already queued: ${data.title || videoId}` });
          continue;
        }

        const song = { id: videoId, title: data.title || videoId, duration: data.duration || 0, filename };

        if (fs.existsSync(outputPath)) {
          queue.push(song); saveQueue();
          io.emit('queueUpdate', queue);
          socket.emit('status', { type: 'success', message: `Queued existing file: ${song.title}` });
          continue;
        }

        downloadJobs.push({ videoUrl, outputPath, song, socketId: socket.id });
        socket.emit('status', { type: 'info', message: `Queued download: ${song.title}` });
      }

      processDownloads();
      if (!currentSong && queue.length > 0) nextSong();
    } catch (err) {
      console.error('[YouTube Error]', err.message);
      socket.emit('status', { type: 'error', message: `Error: ${err.message}` });
    }
  });

  socket.on('skip', () => {
    console.log('[Skip] Skipping current song');
    if (autoAdvanceTimer) clearTimeout(autoAdvanceTimer);
    nextSong();
  });

  socket.on('removeFromQueue', (songId) => {
    queue = queue.filter(s => s.id !== songId);
    saveQueue();
    io.emit('queueUpdate', queue);
  });

  socket.on('reorderQueue', (newQueue) => {
    queue = sanitizeQueueEntries(newQueue, 'Reorder').valid;
    saveQueue();
    io.emit('queueUpdate', queue);
  });

  socket.on('setGlobalVolume', (vol) => {
    const volume = Number(vol);
    if (Number.isFinite(volume) && volume >= 0 && volume <= 1) {
      globalVolume = volume;
      io.emit('globalVolume', globalVolume);
    }
  });

  socket.on('disconnect', () => {
    devices.delete(socket.id);
    skipVotes.delete(socket.id);
    if (socket.id === syncAnchorId) syncAnchorId = null;
    getCurrentSyncAnchorId();
    io.emit('deviceCount', devices.size);
    emitSyncRoles();
    console.log(`[-] Device disconnected: ${socket.id}`);
  });

  socket.on('voteSkip', () => {
    skipVotes.set(socket.id, true);
    const needed  = votesNeededToSkip();
    const current = skipVotes.size;
    io.emit('skipVotes', { current, needed });
    if (current >= needed) {
      console.log(`[Vote Skip] ${current}/${needed} votes reached!`);
      skipVotes.clear();
      socket.emit('status', { type: 'success', message: 'Skip voting passed! ✓' });
      if (autoAdvanceTimer) clearTimeout(autoAdvanceTimer);
      nextSong();
    } else {
      socket.emit('status', { type: 'info', message: `Vote recorded (${current}/${needed})` });
    }
  });

  socket.on('getHistory',   () => socket.emit('history', history));
  socket.on('getFavorites', () => socket.emit('favorites', [...favorites]));

  socket.on('toggleFavorite', (songId) => {
    if (favorites.has(songId)) {
      favorites.delete(songId);
      socket.emit('status', { type: 'info', message: 'Removed from favorites' });
    } else {
      favorites.add(songId);
      socket.emit('status', { type: 'success', message: 'Added to favorites ★' });
    }
    saveFavorites();
    io.emit('favoritesUpdate', [...favorites]);
  });

  socket.on('heartbeat', (data) => socket.broadcast.emit('heartbeat', data));

  socket.on('requestBeatLattice', () => {
    if (currentSong && startTime) {
      const bpm = 128, interval = 60000 / bpm;
      const beats = Array.from({ length: 1000 }, (_, i) => startTime + i * interval);
      socket.emit('beatLattice', { startTime, bpm, beats });
    }
  });

  socket.on('recordPlayback', (songId) => {
    if (!songStats.has(songId)) songStats.set(songId, {});
    const stat = songStats.get(songId);
    stat.lastPlayed = Date.now();
    stat.playCount  = (stat.playCount || 0) + 1;
    saveStats();
  });

  socket.on('getLastPlayed', () => socket.emit('lastPlayed', Object.fromEntries(songStats)));

  socket.on('rateSong', ({ songId, rating }) => {
    if (rating >= 1 && rating <= 5) {
      songRatings.set(songId, rating);
      saveRatings();
      socket.emit('status', { type: 'success', message: `Rated: ${rating} ⭐` });
      io.emit('ratingsUpdate', Object.fromEntries(songRatings));
    }
  });

  socket.on('getTopRated', () => {
    const topSongs = queue
      .filter(s => songRatings.has(s.id))
      .sort((a, b) => (songRatings.get(b.id) || 0) - (songRatings.get(a.id) || 0))
      .slice(0, 10);
    socket.emit('topRated', topSongs);
  });

  socket.on('reportRTT', (rtt) => {
    networkMetrics.samples.push(rtt);
    if (networkMetrics.samples.length > 20) networkMetrics.samples.shift();
    networkMetrics.avgRTT = networkMetrics.samples.reduce((a, b) => a + b, 0) / networkMetrics.samples.length;
    const variance = networkMetrics.samples.reduce(
      (sum, s) => sum + Math.pow(s - networkMetrics.avgRTT, 2), 0
    ) / networkMetrics.samples.length;
    networkMetrics.jitter = Math.sqrt(variance);

    let quality = 'GOOD';
    if (networkMetrics.avgRTT > 100) quality = 'POOR';
    else if (networkMetrics.avgRTT > 50) quality = 'FAIR';
    let profile = 'lan';
    if (networkMetrics.avgRTT > 25 || networkMetrics.jitter > 8)  profile = 'stable-wifi';
    if (networkMetrics.avgRTT > 70 || networkMetrics.jitter > 20) profile = 'weak-wifi';

    socket.emit('networkQuality', {
      quality, profile,
      rtt:    networkMetrics.avgRTT.toFixed(1),
      jitter: networkMetrics.jitter.toFixed(1)
    });
  });
});

// ─── Download Worker ──────────────────────────────────────────────────────────
async function processDownloads() {
  if (isDownloading || downloadJobs.length === 0) return;
  if (!ytDlpStatus.ready || !ytDlp) {
    console.warn(`[Downloads] ${ytDlpStatus.message}`);
    downloadJobs = [];
    return;
  }
  isDownloading = true;
  const { videoUrl, outputPath, song, socketId } = downloadJobs.shift();
  const emitter = io.sockets.sockets.get(socketId);
  try {
    if (!fs.existsSync(outputPath)) {
      await ytDlp.execPromise(ytDlpArgs([
        videoUrl, '-x', '--audio-format', 'mp3', '--audio-quality', '0', '-o', outputPath
      ]));
    }
    queue.push(song); saveQueue();
    io.emit('queueUpdate', queue);
    emitter?.emit('status', { type: 'success', message: `Downloaded: ${song.title}` });
    if (!currentSong) nextSong();
  } catch (err) {
    console.error(`[Download Error] ${song.title}:`, err.message);
    emitter?.emit('status', { type: 'error', message: `Download failed: ${song.title}` });
  } finally {
    isDownloading = false;
    processDownloads();
  }
}

// ─── Core Playback Logic ──────────────────────────────────────────────────────
function nextSong() {
  queue = sanitizeQueueEntries(queue, 'Playback').valid;
  saveQueue();
  skipVotes.clear();

  if (queue.length === 0) {
    currentSong = null;
    startTime   = null;
    saveQueue();
    broadcastState();
    console.log('[Queue] Empty — waiting for songs.');
    return;
  }

  currentSong = null;
  while (queue.length > 0 && !currentSong) {
    const candidate = queue.shift();
    if (hasAudioFile(candidate)) currentSong = candidate;
    else console.warn(`[Playback] Skipping missing audio: "${candidate?.title || candidate?.id}"`);
  }
  saveQueue();

  if (!currentSong) {
    startTime = null;
    broadcastState();
    console.log('[Queue] No playable audio files remain.');
    return;
  }

  // ★ KEY CHANGE: startTime = Date.now() — no artificial 3s delay.
  //   The client computes elapsed from (serverNow - startTime) in the packet.
  //   Local MP3 files load in <100ms so we give just 500ms breathing room.
  startTime = Date.now() + 500;

  history.unshift({
    ...currentSong,
    playedAt:   Date.now(),
    rating:     songRatings.get(currentSong.id) || 0,
    isFavorite: favorites.has(currentSong.id)
  });
  if (history.length > 100) history.pop();
  saveHistory();

  console.log(`[Now Playing] "${currentSong.title}" → starts at ${new Date(startTime).toISOString()}`);

  // ★ broadcastState() builds a fresh packet with serverNow + elapsedMs
  //   so every device (including mid-song joiners) gets exact position.
  broadcastState();
  io.emit('queueUpdate', queue);
  io.emit('history', history);

  if (autoAdvanceTimer) clearTimeout(autoAdvanceTimer);
  autoAdvanceTimer = setTimeout(nextSong, (currentSong.duration || 300) * 1000 + 1000);
}

// ─── REST API ─────────────────────────────────────────────────────────────────
app.get('/api/queue', (req, res) => res.json({ queue, currentSong, startTime }));

app.post('/api/add', express.json(), (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'URL required' });
  io.emit('incomingAdd', url);
  res.json({ status: 'Added to queue', url });
});

app.post('/api/skip', (req, res) => {
  if (autoAdvanceTimer) clearTimeout(autoAdvanceTimer);
  nextSong();
  res.json({ status: 'Skipped' });
});

app.get('/api/export/top-rated', (req, res) => {
  const topSongs = queue
    .filter(s => (songRatings.get(s.id) || 0) >= 4)
    .map(s => `/audio/${s.filename}`)
    .join('\n');
  res.type('text/plain');
  res.send(`#EXTM3U\n${topSongs}`);
});

app.get('/api/export/history', (req, res) => res.json(history));

app.get('/api/stats', (req, res) => res.json({
  uptime:           process.uptime(),
  queueLength:      queue.length,
  currentSong:      currentSong?.title || null,
  connectedDevices: devices.size,
  totalFavorites:   favorites.size,
  historyLength:    history.length,
  avgNetworkRTT:    networkMetrics.avgRTT.toFixed(1)
}));

// ─── Graceful Shutdown ────────────────────────────────────────────────────────
process.on('SIGINT', () => {
  console.log('\n[Shutdown] Saving state and exiting...');
  saveQueue(); saveFavorites(); saveHistory(); saveStats(); saveRatings();
  process.exit(0);
});

// ─── Start Server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  const os         = require('os');
  const addresses  = [];
  for (const ifaces of Object.values(os.networkInterfaces()))
    for (const i of ifaces)
      if (i.family === 'IPv4' && !i.internal) addresses.push(i.address);

  console.log('\n🎵 BeatSync is running!');
  console.log(`   Local:   http://localhost:${PORT}`);
  if (addresses.length > 0) {
    console.log('   Network:');
    for (const addr of addresses) console.log(`      http://${addr}:${PORT}`);
  }
  console.log('');

  if (!currentSong && queue.length > 0) {
    console.log('[Queue] Restored saved queue and will start playback now.');
    nextSong();
  }
});