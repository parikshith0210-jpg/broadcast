'use strict';

const express    = require('express');
const http       = require('http');
const { Server } = require('socket.io');
const { execSync } = require('child_process');
const path       = require('path');
const fs         = require('fs');
const YTDlpWrap  = require('yt-dlp-wrap').default;

// ─── Crash protection ─────────────────────────────────────────────────────────
process.on('uncaughtException',  (err) => console.error('[FATAL] uncaughtException:', err));
process.on('unhandledRejection', (err) => console.error('[FATAL] unhandledRejection:', err));

// ─── Config ───────────────────────────────────────────────────────────────────
const CONFIG = {
  PORT:             process.env.PORT || 3000,
  MAX_QUEUE:        100,
  MAX_TITLE_LEN:    200,
  MAX_URL_LEN:      2048,
  DL_TIMEOUT_MS:    5 * 60 * 1000,
  SAVE_DEBOUNCE_MS: 500,
  RATE_LIMIT_EVT:   20,
  MIN_FILE_BYTES:   1024,

  URL_WHITELIST:
    /^https?:\/\/(www\.)?(youtube\.com|youtu\.be|music\.youtube\.com|soundcloud\.com)/i,

  RATE_LIMIT_EXEMPT: new Set([
    'getServerTime',
    'reportRTT',
    'requestState',
    'heartbeat',

    // WebRTC mesh timing signaling
    'mesh:join',
    'mesh:offer',
    'mesh:answer',
    'mesh:ice',

    // WebRTC TalkOver signaling
    'voice:join',
    'voice:offer',
    'voice:answer',
    'voice:ice',
    'voice:stop',

    // Socket-relayed TalkOver fallback
    'voice-relay:start',
    'voice-relay:chunk',
    'voice-relay:stop',
    'voice-pcm:start',
'voice-pcm:chunk',
'voice-pcm:stop'
  ]),

  ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',
};

// ─── yt-dlp Resolution ───────────────────────────────────────────────────────
function findExecutable(name) {
  try {
    const cmd = process.platform === 'win32'
      ? `where ${name}`
      : `command -v ${name}`;

    return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
      .split(/\r?\n/)[0] || null;
  } catch {
    return null;
  }
}

function resolveYtDlpRunner() {
  const direct = findExecutable('yt-dlp') || findExecutable('yt_dlp');

  if (direct) {
    return {
      binary: direct,
      prefixArgs: [],
      source: 'binary'
    };
  }

  const python =
    findExecutable('python') ||
    findExecutable('python3') ||
    findExecutable('py');

  if (python) {
    const base = path.basename(python).toLowerCase();
    const isPyLauncher = base === 'py' || base === 'py.exe';

    const prefixArgs = isPyLauncher
      ? ['-3', '-m', 'yt_dlp']
      : ['-m', 'yt_dlp'];

    return {
      binary: python,
      prefixArgs,
      source: 'python-module'
    };
  }

  return null;
}

function verifyYtDlpRunner(runner) {
  if (!runner) {
    return {
      ready: false,
      message: 'yt-dlp not found.'
    };
  }

  try {
    execSync(`"${runner.binary}" ${[...runner.prefixArgs, '--version'].join(' ')}`, {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    return {
      ready: true,
      message: ''
    };
  } catch (err) {
    const detail = err?.stderr?.toString().trim() || err.message;

    return {
      ready: false,
      message: `yt-dlp not working: ${detail}`
    };
  }
}

const ytDlpRunner = resolveYtDlpRunner();
const ytDlpStatus = verifyYtDlpRunner(ytDlpRunner);

if (!ytDlpStatus.ready) {
  console.warn(`\n[Startup] ${ytDlpStatus.message}`);
}

function ytDlpReady() {
  return ytDlpStatus.ready && !!ytDlpRunner;
}

function ytArgs(args) {
  return ytDlpRunner
    ? [...ytDlpRunner.prefixArgs, ...args]
    : args;
}

const ytDlp = ytDlpReady()
  ? new YTDlpWrap(ytDlpRunner.binary)
  : null;

// ─── Express + Socket.io ─────────────────────────────────────────────────────
const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: '*' },

  // Raised because voice-relay chunks can be binary payloads.
  // 2MB is still conservative.
  maxHttpBufferSize: 2e6,
});

app.use(express.static(path.join(__dirname, 'public')));
app.use('/audio', express.static(path.join(__dirname, 'audio')));
app.use(express.json({ limit: '100kb' }));

const audioDir = path.join(__dirname, 'audio');

if (!fs.existsSync(audioDir)) {
  fs.mkdirSync(audioDir, { recursive: true });
}

// ─── Input validation ─────────────────────────────────────────────────────────
function isValidUrl(url) {
  if (typeof url !== 'string') return false;
  if (url.length > CONFIG.MAX_URL_LEN) return false;

  return CONFIG.URL_WHITELIST.test(url.trim());
}

function isValidSongId(id) {
  return typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
}

function isValidVolume(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1;
}

function sanitizeTitle(str) {
  if (typeof str !== 'string') return 'Unknown';

  return str
    .trim()
    .slice(0, CONFIG.MAX_TITLE_LEN)
    .replace(/[<>"]/g, '');
}

// ─── Persistence ──────────────────────────────────────────────────────────────
const FILES = {
  queue:   path.join(__dirname, 'queue.json'),
  history: path.join(__dirname, 'history.json'),
  favs:    path.join(__dirname, 'favorites.json'),
  stats:   path.join(__dirname, 'song-stats.json'),
  ratings: path.join(__dirname, 'ratings.json'),
};

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

const _saveTimers = {};

function saveJSON(key, data) {
  clearTimeout(_saveTimers[key]);

  _saveTimers[key] = setTimeout(() => {
    try {
      fs.writeFileSync(FILES[key], JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(`[Save] ${key} failed:`, err.message);
    }
  }, CONFIG.SAVE_DEBOUNCE_MS);
}

function flushAll() {
  Object.keys(_saveTimers).forEach(k => clearTimeout(_saveTimers[k]));

  const writes = [
    [FILES.queue,   queue],
    [FILES.history, history.slice(0, 100)],
    [FILES.favs,    [...favorites]],
    [FILES.stats,   [...songStats]],
    [FILES.ratings, [...songRatings]],
  ];

  for (const [file, data] of writes) {
    try {
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(`[Flush] ${file}:`, err.message);
    }
  }
}

// ─── Audio file helpers ───────────────────────────────────────────────────────
function hasAudioFile(song) {
  if (!song?.filename || typeof song.filename !== 'string') return false;

  if (song.filename !== path.basename(song.filename)) return false;

  return fs.existsSync(path.join(audioDir, song.filename));
}

function sanitizeQueueEntries(entries, label = 'Queue') {
  const arr = Array.isArray(entries) ? entries : [];
  const valid = arr.filter(s => hasAudioFile(s));
  const dropped = arr.length - valid.length;

  if (dropped > 0) {
    console.warn(`[${label}] Dropped ${dropped} entries with missing audio`);
  }

  return {
    valid,
    removed: dropped
  };
}

// ─── Global state ─────────────────────────────────────────────────────────────
let queue = sanitizeQueueEntries(readJSON(FILES.queue, []), 'Startup').valid;

let currentSong = null;
let startTime = null;
let autoTimer = null;
let hostSocketId = null;
let globalVolume = 1.0;
let isDownloading = false;
let dlJobs = [];

const devices = new Set();
const skipVotes = new Map();

let history = readJSON(FILES.history, []);
let favorites = new Set(readJSON(FILES.favs, []));
let songStats = new Map(readJSON(FILES.stats, []));
let songRatings = new Map(readJSON(FILES.ratings, []));
let netMetrics = {
  avgRTT: 0,
  jitter: 0,
  samples: []
};

saveJSON('queue', queue);

// ─── Access helpers ───────────────────────────────────────────────────────────
function isHostSocket(socket) {
  return socket && socket.id === hostSocketId;
}

function rejectGuest(socket, message = 'Only the host can do that') {
  socket.emit('status', {
    type: 'error',
    message
  });
}

function requireAdmin(req, res, next) {
  if (!CONFIG.ADMIN_TOKEN) {
    return res.status(403).json({
      error: 'REST control disabled. Set ADMIN_TOKEN to enable this endpoint.'
    });
  }

  const token =
    req.headers['x-admin-token'] ||
    req.query.token ||
    req.body?.token;

  if (token !== CONFIG.ADMIN_TOKEN) {
    return res.status(401).json({
      error: 'Invalid admin token'
    });
  }

  next();
}

// ─── Rate limiter ─────────────────────────────────────────────────────────────
function makeRateLimiter() {
  let count = 0;
  let windowStart = Date.now();

  return () => {
    const now = Date.now();

    if (now - windowStart > 1000) {
      count = 0;
      windowStart = now;
    }

    count++;

    return count <= CONFIG.RATE_LIMIT_EVT;
  };
}

// ─── State packet ─────────────────────────────────────────────────────────────
function buildState() {
  const now = Date.now();

  return {
    queue,
    currentSong,
    startTime,

    serverNow: now,

    elapsedMs: (currentSong && startTime)
      ? Math.max(0, now - startTime)
      : 0,

    globalVolume,
    favorites: [...favorites],
    hostId: hostSocketId,
  };
}

function broadcastState() {
  io.emit('state', buildState());
}

// ─── Host management ──────────────────────────────────────────────────────────
function assignHost(socketId) {
  hostSocketId = socketId || null;

  if (!socketId) {
    console.log('[Host] Room empty — no host');

    io.emit('mesh:host', {
      hostId: null,
      isHost: false
    });

    io.emit('voice:host', {
      hostId: null,
      isHost: false
    });

    broadcastState();
    return;
  }

  console.log(`[Host] Assigned to ${socketId}`);

  for (const [id, s] of io.sockets.sockets) {
    const isHost = id === socketId;

    s.emit('role', { isHost });

    s.emit('mesh:host', {
      hostId: socketId,
      isHost
    });

    s.emit('voice:host', {
      hostId: socketId,
      isHost
    });
  }

  io.to(socketId).emit('voice:listeners', {
    listeners: [...devices].filter(id => id !== socketId)
  });

  broadcastState();
}

// ─── Network quality broadcast ────────────────────────────────────────────────
setInterval(() => {
  const avg = netMetrics.avgRTT;

  const quality = avg > 100
    ? 'POOR'
    : avg > 50
      ? 'FAIR'
      : 'GOOD';

  io.emit('networkQuality', {
    quality,
    rtt: avg.toFixed(1),
    jitter: netMetrics.jitter.toFixed(1),
  });
}, 10_000);

// ─── Shared YouTube enqueue logic ─────────────────────────────────────────────
async function enqueueYoutube(url, emitterSocket = null) {
  if (!isValidUrl(url)) {
    emitterSocket?.emit('status', {
      type: 'error',
      message: 'Invalid or unsupported URL'
    });

    throw new Error('Invalid URL');
  }

  if (!ytDlpReady() || !ytDlp) {
    emitterSocket?.emit('status', {
      type: 'error',
      message: ytDlpStatus.message
    });

    throw new Error(ytDlpStatus.message);
  }

  if (queue.length >= CONFIG.MAX_QUEUE) {
    emitterSocket?.emit('status', {
      type: 'error',
      message: `Queue full (max ${CONFIG.MAX_QUEUE})`
    });

    throw new Error('Queue full');
  }

  emitterSocket?.emit('status', {
    type: 'info',
    message: 'Fetching metadata...'
  });

  const info = await ytDlp.execPromise(
    ytArgs([url.trim(), '--flat-playlist', '-j'])
  );

  const lines = info.trim().split('\n').filter(Boolean);

  emitterSocket?.emit('status', {
    type: 'info',
    message: `Found ${lines.length} track(s). Queuing...`
  });

  let added = 0;

  for (const line of lines) {
    if (queue.length >= CONFIG.MAX_QUEUE) {
      emitterSocket?.emit('status', {
        type: 'info',
        message: `Queue full — stopped at ${added} tracks`
      });

      break;
    }

    let data;

    try {
      data = JSON.parse(line);
    } catch {
      continue;
    }

    const id = data.id;

    if (!isValidSongId(id)) continue;

    const filename = `${id}.mp3`;

    const videoUrl =
      data.webpage_url ||
      (typeof data.url === 'string' && data.url.startsWith('http')
        ? data.url
        : `https://www.youtube.com/watch?v=${id}`);

    const title = sanitizeTitle(data.title || id);
    const outputPath = path.join(audioDir, filename);

    if (queue.some(s => s.id === id) || currentSong?.id === id) {
      emitterSocket?.emit('status', {
        type: 'info',
        message: `Already queued: ${title}`
      });

      continue;
    }

    const song = {
      id,
      title,
      duration: Number(data.duration) || 0,
      filename
    };

    if (fs.existsSync(outputPath)) {
      queue.push(song);

      saveJSON('queue', queue);
      io.emit('queueUpdate', queue);

      emitterSocket?.emit('status', {
        type: 'success',
        message: `Queued: ${title}`
      });

      added++;
    } else {
      dlJobs.push({
        vUrl: videoUrl,
        out: outputPath,
        song,
        socketId: emitterSocket?.id || null
      });

      emitterSocket?.emit('status', {
        type: 'info',
        message: `Downloading: ${title}`
      });

      added++;
    }
  }

  processDL();

  if (!currentSong && queue.length > 0) {
    nextSong();
  }

  return {
    added,
    pendingDownloads: dlJobs.length
  };
}

// ─── WebSocket handlers ───────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[+] ${socket.id}`);
  // ── Socket PCM TalkOver Relay ───────────────────────────────────────────────
// Reliable mic-over-Cloudflare fallback.
// Host sends raw compressed-size PCM chunks through Socket.IO.
// Server only relays. Music playback is untouched.

socket.on('voice-pcm:start', ({ sampleRate } = {}) => {
  if (socket.id !== hostSocketId) {
    rejectGuest(socket, 'Only the host can broadcast voice');
    return;
  }

  const sr = Number(sampleRate) || 16000;

  console.log(`[VoicePCM] start from host ${socket.id}, sampleRate=${sr}`);

  socket.broadcast.emit('voice-pcm:start', {
    hostId: socket.id,
    sampleRate: sr
  });
});

socket.on('voice-pcm:chunk', ({ seq, sampleRate, pcm } = {}) => {
  if (socket.id !== hostSocketId) return;
  if (!pcm) return;

  socket.broadcast.emit('voice-pcm:chunk', {
    hostId: socket.id,
    seq,
    sampleRate: Number(sampleRate) || 16000,
    pcm
  });
});

socket.on('voice-pcm:stop', () => {
  if (socket.id !== hostSocketId) return;

  console.log('[VoicePCM] stop');

  socket.broadcast.emit('voice-pcm:stop', {
    hostId: socket.id
  });
});

  const withinLimit = makeRateLimiter();

  socket.use(([event], next) => {
    if (CONFIG.RATE_LIMIT_EXEMPT.has(event)) {
      return next();
    }

    if (withinLimit()) return next();

    console.warn(`[Rate] ${socket.id} exceeded limit on "${event}" — disconnecting`);

    socket.emit('status', {
      type: 'error',
      message: 'Too many requests'
    });

    socket.disconnect(true);
  });

  devices.add(socket.id);
  io.emit('deviceCount', devices.size);

  if (!hostSocketId) {
    assignHost(socket.id);
  } else {
    const isHost = socket.id === hostSocketId;

    socket.emit('role', { isHost });

    socket.emit('mesh:host', {
      hostId: hostSocketId,
      isHost
    });

    socket.emit('voice:host', {
      hostId: hostSocketId,
      isHost
    });
  }

  socket.emit('state', buildState());

  // ── Time sync ────────────────────────────────────────────────────────────
  socket.on('getServerTime', () => {
    socket.emit('serverTime', Date.now());
  });

  socket.on('requestState', () => {
    socket.emit('state', buildState());
  });

  // ── WebRTC signaling helpers ─────────────────────────────────────────────
  function canSignalTo(peerId) {
    return (
      typeof peerId === 'string' &&
      peerId !== socket.id &&
      io.sockets.sockets.has(peerId)
    );
  }

  // ── WebRTC mesh signaling ────────────────────────────────────────────────
  socket.on('mesh:join', () => {
    socket.emit('mesh:host', {
      hostId: hostSocketId,
      isHost: socket.id === hostSocketId
    });
  });

  socket.on('mesh:offer', ({ to, offer }) => {
    if (!canSignalTo(to) || !offer) return;

    io.to(to).emit('mesh:offer', {
      from: socket.id,
      offer
    });
  });

  socket.on('mesh:answer', ({ to, answer }) => {
    if (!canSignalTo(to) || !answer) return;

    io.to(to).emit('mesh:answer', {
      from: socket.id,
      answer
    });
  });

  socket.on('mesh:ice', ({ to, candidate }) => {
    if (!canSignalTo(to) || !candidate) return;

    io.to(to).emit('mesh:ice', {
      from: socket.id,
      candidate
    });
  });

  // ── TalkOver Voice WebRTC Signaling ─────────────────────────────────────
  socket.on('voice:join', () => {
    const isHost = socket.id === hostSocketId;

    socket.emit('voice:host', {
      hostId: hostSocketId,
      isHost
    });

    if (isHost) {
      socket.emit('voice:listeners', {
        listeners: [...devices].filter(id => id !== hostSocketId)
      });
    } else if (hostSocketId) {
      io.to(hostSocketId).emit('voice:listener-join', {
        listenerId: socket.id
      });
    }
  });

  socket.on('voice:offer', ({ to, offer }) => {
    if (!canSignalTo(to) || !offer) return;

    io.to(to).emit('voice:offer', {
      from: socket.id,
      offer
    });
  });

  socket.on('voice:answer', ({ to, answer }) => {
    if (!canSignalTo(to) || !answer) return;

    io.to(to).emit('voice:answer', {
      from: socket.id,
      answer
    });
  });

  socket.on('voice:ice', ({ to, candidate }) => {
    if (!canSignalTo(to) || !candidate) return;

    io.to(to).emit('voice:ice', {
      from: socket.id,
      candidate
    });
  });

  socket.on('voice:stop', () => {
    if (socket.id !== hostSocketId) return;

    socket.broadcast.emit('voice:stop');
  });

  // ── Socket-relayed TalkOver fallback ─────────────────────────────────────
  // This carries compressed mic chunks over Socket.IO.
  // It is used when WebRTC media fails over tunnels / strict NAT.
  // Only host is allowed to publish chunks.
  socket.on('voice-relay:start', ({ mimeType } = {}) => {
    if (socket.id !== hostSocketId) {
      rejectGuest(socket, 'Only the host can broadcast voice');
      return;
    }

    console.log(`[VoiceRelay] start from host ${socket.id} mime=${mimeType || 'unknown'}`);

    socket.broadcast.emit('voice-relay:start', {
      hostId: socket.id,
      mimeType: mimeType || 'audio/webm'
    });
  });

  socket.on('voice-relay:chunk', ({ seq, mimeType, chunk } = {}) => {
    if (socket.id !== hostSocketId) return;
    if (!chunk) return;

    socket.broadcast.emit('voice-relay:chunk', {
      hostId: socket.id,
      seq,
      mimeType,
      chunk
    });
  });

  socket.on('voice-relay:stop', () => {
    if (socket.id !== hostSocketId) return;

    console.log('[VoiceRelay] stop');

    socket.broadcast.emit('voice-relay:stop', {
      hostId: socket.id
    });
  });

  // ── Add YouTube — HOST ONLY ───────────────────────────────────────────────
  socket.on('addYoutube', async (url) => {
    if (!isHostSocket(socket)) {
      rejectGuest(socket, 'Only the host can add songs');
      return;
    }

    try {
      await enqueueYoutube(url, socket);
    } catch (err) {
      console.error('[addYoutube]', err.message);
    }
  });

  // ── Skip — HOST ONLY ──────────────────────────────────────────────────────
  socket.on('skip', () => {
    if (!isHostSocket(socket)) {
      rejectGuest(socket, 'Only the host can skip');
      return;
    }

    if (autoTimer) clearTimeout(autoTimer);

    nextSong();
  });

  // ── Remove from queue — HOST ONLY ─────────────────────────────────────────
  socket.on('removeFromQueue', (songId) => {
    if (!isHostSocket(socket)) return;
    if (!isValidSongId(songId)) return;

    queue = queue.filter(s => s.id !== songId);

    saveJSON('queue', queue);
    io.emit('queueUpdate', queue);
  });

  // ── Reorder queue — HOST ONLY ─────────────────────────────────────────────
  socket.on('reorderQueue', (newQueue) => {
    if (!isHostSocket(socket)) return;
    if (!Array.isArray(newQueue)) return;

    queue = sanitizeQueueEntries(newQueue, 'Reorder')
      .valid
      .slice(0, CONFIG.MAX_QUEUE);

    saveJSON('queue', queue);
    io.emit('queueUpdate', queue);
  });

  // ── Volume — HOST ONLY ────────────────────────────────────────────────────
  socket.on('setGlobalVolume', (vol) => {
    if (!isHostSocket(socket)) return;
    if (!isValidVolume(vol)) return;

    globalVolume = Number(vol);

    io.emit('globalVolume', globalVolume);
  });

  // ── Vote skip — disabled for guests/listeners ─────────────────────────────
  socket.on('voteSkip', () => {
    if (!isHostSocket(socket)) {
      rejectGuest(socket, 'Only the host can skip');
      return;
    }

    if (autoTimer) clearTimeout(autoTimer);

    nextSong();
  });

  // ── Favorites — HOST ONLY ─────────────────────────────────────────────────
  socket.on('toggleFavorite', (id) => {
    if (!isHostSocket(socket)) {
      rejectGuest(socket, 'Only the host can favorite songs');
      return;
    }

    if (!isValidSongId(id)) return;

    favorites.has(id)
      ? favorites.delete(id)
      : favorites.add(id);

    saveJSON('favs', [...favorites]);
    io.emit('favoritesUpdate', [...favorites]);
  });

  socket.on('getFavorites', () => {
    socket.emit('favorites', [...favorites]);
  });

  // ── Ratings — HOST ONLY ──────────────────────────────────────────────────
  socket.on('rateSong', ({ songId, rating }) => {
    if (!isHostSocket(socket)) {
      rejectGuest(socket, 'Only the host can rate songs');
      return;
    }

    if (!isValidSongId(songId)) return;

    const r = Number(rating);

    if (!Number.isInteger(r) || r < 1 || r > 5) return;

    songRatings.set(songId, r);

    saveJSON('ratings', [...songRatings]);
    io.emit('ratingsUpdate', Object.fromEntries(songRatings));
  });

  socket.on('getTopRated', () => {
    const top = queue
      .filter(s => songRatings.has(s.id))
      .sort((a, b) => (songRatings.get(b.id) || 0) - (songRatings.get(a.id) || 0))
      .slice(0, 10);

    socket.emit('topRated', top);
  });

  // ── History ───────────────────────────────────────────────────────────────
  socket.on('getHistory', () => {
    socket.emit('history', history.slice(0, 50));
  });

  socket.on('getLastPlayed', () => {
    socket.emit('lastPlayed', Object.fromEntries(songStats));
  });

  // ── Playback stats — allowed for listeners too ────────────────────────────
  socket.on('recordPlayback', (songId) => {
    if (!isValidSongId(songId)) return;

    if (!songStats.has(songId)) {
      songStats.set(songId, {
        playCount: 0
      });
    }

    const s = songStats.get(songId);

    s.lastPlayed = Date.now();
    s.playCount = (s.playCount || 0) + 1;

    saveJSON('stats', [...songStats]);
  });

  // ── RTT reporting ─────────────────────────────────────────────────────────
  socket.on('reportRTT', (rtt) => {
    const r = Number(rtt);

    if (!Number.isFinite(r) || r < 0 || r > 10_000) return;

    netMetrics.samples.push(r);

    if (netMetrics.samples.length > 20) {
      netMetrics.samples.shift();
    }

    const avg =
      netMetrics.samples.reduce((a, b) => a + b, 0) /
      netMetrics.samples.length;

    netMetrics.avgRTT = avg;

    const variance =
      netMetrics.samples.reduce((s, x) => s + (x - avg) ** 2, 0) /
      netMetrics.samples.length;

    netMetrics.jitter = Math.sqrt(variance);

    socket.emit('networkQuality', {
      quality: avg > 100 ? 'POOR' : avg > 50 ? 'FAIR' : 'GOOD',
      rtt: avg.toFixed(1),
      jitter: netMetrics.jitter.toFixed(1),
    });
  });

  // ── Heartbeat relay ───────────────────────────────────────────────────────
  socket.on('heartbeat', (data) => {
    if (typeof data !== 'object' || data === null) return;

    socket.broadcast.emit('heartbeat', data);
  });

  // ── Beat lattice ──────────────────────────────────────────────────────────
  socket.on('requestBeatLattice', () => {
    if (!currentSong || !startTime) return;

    const bpm = 128;
    const interval = 60000 / bpm;

    const beats = Array.from(
      { length: 1000 },
      (_, i) => startTime + i * interval
    );

    socket.emit('beatLattice', {
      startTime,
      bpm,
      beats
    });
  });

  // ── Disconnect ────────────────────────────────────────────────────────────
  socket.on('disconnect', (reason) => {
    console.log(`[-] ${socket.id} (${reason})`);

    devices.delete(socket.id);
    skipVotes.delete(socket.id);

    socket.broadcast.emit('mesh:peer-left', socket.id);
    socket.broadcast.emit('voice:peer-left', socket.id);
    socket.broadcast.emit('voice-relay:stop', { hostId: socket.id });
    socket.broadcast.emit('voice-pcm:stop', { hostId: socket.id });
    socket.broadcast.emit('mesh:peer-left', socket.id);
socket.broadcast.emit('voice:peer-left', socket.id);
socket.broadcast.emit('voice-relay:stop', { hostId: socket.id });
socket.broadcast.emit('voice-pcm:stop', { hostId: socket.id });

    io.emit('deviceCount', devices.size);

    if (socket.id === hostSocketId) {
      const next = devices.values().next().value || null;
      assignHost(next);
    }
  });
});

// ─── Download worker ──────────────────────────────────────────────────────────
async function processDL() {
  if (isDownloading || !dlJobs.length || !ytDlpReady()) return;

  isDownloading = true;

  const {
    vUrl,
    out,
    song,
    socketId
  } = dlJobs.shift();

  const emitter = socketId
    ? io.sockets.sockets.get(socketId)
    : null;

  let finished = false;
  let timedOut = false;

  const timeoutId = setTimeout(() => {
    if (finished) return;

    timedOut = true;

    console.error(`[DL] Timeout warning: ${song.title}`);

    emitter?.emit('status', {
      type: 'error',
      message: `Download is taking too long: ${song.title}`
    });

    // Do NOT start another worker here.
    // yt-dlp may still be running.
  }, CONFIG.DL_TIMEOUT_MS);

  try {
    if (!fs.existsSync(out)) {
      await ytDlp.execPromise(
        ytArgs([
          vUrl,
          '-x',
          '--audio-format',
          'mp3',
          '--audio-quality',
          '0',
          '--no-playlist',
          '-o',
          out,
        ])
      );
    }

    if (timedOut) {
      throw new Error('Download timed out');
    }

    finished = true;
    clearTimeout(timeoutId);

    if (!fs.existsSync(out) || fs.statSync(out).size < CONFIG.MIN_FILE_BYTES) {
      throw new Error('Output file missing or too small');
    }

    queue.push(song);

    saveJSON('queue', queue);
    io.emit('queueUpdate', queue);

    emitter?.emit('status', {
      type: 'success',
      message: `Downloaded: ${song.title}`
    });

    if (!currentSong) nextSong();
  } catch (err) {
    finished = true;
    clearTimeout(timeoutId);

    try {
      if (fs.existsSync(out)) fs.unlinkSync(out);
    } catch {}

    console.error(`[DL] Failed: ${song.title}`, err.message);

    emitter?.emit('status', {
      type: 'error',
      message: `Download failed: ${song.title}`
    });
  } finally {
    isDownloading = false;
    processDL();
  }
}

// ─── Playback engine ──────────────────────────────────────────────────────────
function nextSong() {
  queue = sanitizeQueueEntries(queue, 'Playback').valid;

  saveJSON('queue', queue);

  skipVotes.clear();

  if (queue.length === 0) {
    currentSong = null;
    startTime = null;

    broadcastState();

    console.log('[Queue] Empty');

    return;
  }

  currentSong = null;

  while (queue.length > 0 && !currentSong) {
    const candidate = queue.shift();

    if (hasAudioFile(candidate)) {
      currentSong = candidate;
    } else {
      console.warn(`[Playback] Skipping missing file: ${candidate?.filename}`);
    }
  }

  saveJSON('queue', queue);

  if (!currentSong) {
    startTime = null;

    broadcastState();

    console.log('[Queue] No playable files remain');

    return;
  }

  startTime = Date.now() + 500;

  history.unshift({
    ...currentSong,
    playedAt: Date.now(),
    rating: songRatings.get(currentSong.id) || 0,
    isFavorite: favorites.has(currentSong.id),
  });

  if (history.length > 100) history.pop();

  saveJSON('history', history);

  console.log(`[▶] "${currentSong.title}"`);

  broadcastState();
  io.emit('queueUpdate', queue);
  io.emit('history', history);

  if (autoTimer) clearTimeout(autoTimer);

  autoTimer = setTimeout(
    nextSong,
    (currentSong.duration || 300) * 1000 + 1500
  );
}

// ─── REST API ─────────────────────────────────────────────────────────────────
app.get('/api/stats', (_, res) => res.json({
  uptime: Math.floor(process.uptime()),
  queue: queue.length,
  song: currentSong?.title || null,
  devices: devices.size,
  host: hostSocketId || null,
  dlPending: dlJobs.length,
  avgRTT: netMetrics.avgRTT.toFixed(1),
}));

app.get('/api/queue', (_, res) => {
  res.json({
    queue,
    currentSong,
    startTime
  });
});

app.get('/api/export/history', (_, res) => {
  res.json(history);
});

app.get('/api/storage', (_, res) => {
  try {
    const files = fs
      .readdirSync(audioDir)
      .filter(f => f.endsWith('.mp3'));

    const total = files.reduce((sum, f) => {
      try {
        return sum + fs.statSync(path.join(audioDir, f)).size;
      } catch {
        return sum;
      }
    }, 0);

    res.json({
      files: files.length,
      totalMB: (total / 1024 / 1024).toFixed(2)
    });
  } catch (err) {
    res.status(500).json({
      error: err.message
    });
  }
});

// Dangerous REST controls require ADMIN_TOKEN.
app.post('/api/skip', requireAdmin, (_, res) => {
  if (autoTimer) clearTimeout(autoTimer);

  nextSong();

  res.json({
    status: 'skipped'
  });
});

// REST add requires ADMIN_TOKEN and uses shared enqueue logic.
app.post('/api/add', requireAdmin, async (req, res) => {
  const { url } = req.body || {};

  if (!isValidUrl(url)) {
    return res.status(400).json({
      error: 'Invalid URL'
    });
  }

  try {
    const result = await enqueueYoutube(url, null);

    res.json({
      status: 'queued',
      ...result
    });
  } catch (err) {
    res.status(500).json({
      error: err.message
    });
  }
});

app.get('/api/export/top-rated', (_, res) => {
  const top = queue
    .filter(s => (songRatings.get(s.id) || 0) >= 4)
    .map(s => `/audio/${s.filename}`)
    .join('\n');

  res
    .type('text/plain')
    .send(`#EXTM3U\n${top}`);
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────
function shutdown(sig) {
  console.log(`\n[Shutdown] ${sig} — saving state...`);

  flushAll();

  server.close(() => process.exit(0));

  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = CONFIG.PORT;

server.listen(PORT, '0.0.0.0', () => {
  const os = require('os');
  const addrs = [];

  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces) {
      if (i.family === 'IPv4' && !i.internal) {
        addrs.push(i.address);
      }
    }
  }

  console.log(`\n🎵 BeatSync → http://localhost:${PORT}`);

  addrs.forEach(a => console.log(`   LAN: http://${a}:${PORT}`));

  console.log(`   yt-dlp: ${ytDlpReady() ? '✓ ready' : '✗ not available'}`);

  if (CONFIG.ADMIN_TOKEN) {
    console.log('   REST:   admin token set ✓');
  } else {
    console.log('   REST:   write endpoints disabled (set ADMIN_TOKEN to enable)');
  }

  console.log('');

  if (queue.length > 0 && !currentSong) {
    console.log(`[Queue] Restoring ${queue.length} songs`);
    nextSong();
  }
});