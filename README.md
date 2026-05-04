```md
# 🎵 BeatSync Personal

A personal synchronized music system for your own devices and small listening sessions.

BeatSync lets one **Host** control the queue while all other devices join as **Listeners**. Everyone hears the same song in sync using the Web Audio API, server time anchoring, background clock calibration, and optional WebRTC host-star mesh timing.

---

## Current Features

- Host-controlled queue
- Listener-only mode for guests
- Large **Tap to Tune In** overlay to unlock mobile browser audio
- YouTube video / playlist import using `yt-dlp`
- Local MP3 serving from `/audio`
- Time-anchor playback synchronization
- Mid-song joining support
- Automatic queue advance
- Host transfer if the current host disconnects
- Optional WebRTC host-star mesh timing layer
- Persistent JSON state files
- Basic REST status / storage endpoints
- Protected REST write endpoints with `ADMIN_TOKEN`

---

## Prerequisites

### 1. Node.js

Install Node.js v18+.

Download from:

```txt
https://nodejs.org
```

Check:

```bash
node -v
npm -v
```

---

### 2. yt-dlp

Used to download YouTube / SoundCloud audio.

| Platform | Command |
|---|---|
| Windows | `winget install yt-dlp` |
| Windows alternative | `choco install yt-dlp` |
| Mac | `brew install yt-dlp` |
| Linux | `sudo wget https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -O /usr/local/bin/yt-dlp && sudo chmod +x /usr/local/bin/yt-dlp` |
| Python fallback | `python -m pip install -U yt-dlp` |

Check:

```bash
yt-dlp --version
```

If installed through Python, make sure one of these is available on PATH:

```bash
python
python3
py
```

---

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Start server
npm start
```

You should see something like:

```txt
🎵 BeatSync → http://localhost:3000
   LAN: http://192.168.1.42:3000
   yt-dlp: ✓ ready
   REST: write endpoints disabled (set ADMIN_TOKEN to enable)
```

Open the LAN URL on your devices:

```txt
http://192.168.1.42:3000
```

---

## Recommended File Structure

```txt
my-beatsync/
├── server.js
├── package.json
├── README.md
├── queue.json              ← auto-created
├── history.json            ← auto-created
├── favorites.json          ← auto-created
├── ratings.json            ← auto-created
├── song-stats.json         ← auto-created
├── audio/                  ← downloaded MP3s
└── public/
    ├── index.html
    ├── client.js
    ├── mesh.js             ← optional WebRTC host-star mesh layer
    └── style.css
```

---

## Usage

### 1. Join the broadcast

Every user first sees:

```txt
Tap to Tune In
```

This is required because mobile browsers block audio until the user taps.

After tapping:

- the app opens
- audio engine unlocks
- socket connects
- device receives role

---

### 2. Host and Listener roles

The first device to join becomes the **Host**.

```txt
Host:
  ✓ Add songs
  ✓ Skip songs
  ✓ Remove queue items
  ✓ Control global volume
  ✓ Manage favorites / ratings

Listeners:
  ✓ See queue
  ✓ See now playing
  ✓ Listen in sync
  ✗ Cannot add songs
  ✗ Cannot skip
  ✗ Cannot remove songs
```

If the Host disconnects, the next connected device is promoted automatically.

---

### 3. Add music

Only the Host can add music.

Paste a YouTube video, YouTube playlist, YouTube Music, or SoundCloud URL:

```txt
https://www.youtube.com/watch?v=...
https://www.youtube.com/playlist?list=...
https://music.youtube.com/...
https://soundcloud.com/...
```

Then click:

```txt
＋ Add
```

The server downloads audio into:

```txt
audio/
```

Songs are queued after download.

---

### 4. Skip / remove

Only the Host can:

- skip current song
- remove queued songs
- reorder queue, if implemented in UI

---

## How Synchronization Works

BeatSync uses a **Time Anchor** model.

### Server state packet

The server sends each client:

```js
{
  currentSong,
  startTime,
  serverNow,
  elapsedMs,
  queue,
  globalVolume,
  hostId
}
```

### Client sync logic

The client immediately calculates:

```js
clockOffset = serverNow - Date.now()
```

Then when audio is decoded, it calculates:

```js
serverElapsedSec = (Date.now() + clockOffset - startTime) / 1000
```

Then playback starts with Web Audio:

```js
source.start(audioCtx.currentTime + smallBuffer, serverElapsedSec + smallBuffer)
```

This allows:

- joining mid-song
- refreshing page mid-song
- new devices joining late
- synced playback without waiting for the next track

---

## WebRTC Host-Star Mesh

BeatSync can optionally use `public/mesh.js`.

This does **not** send audio through WebRTC.

It only sends tiny timing packets:

```txt
host playback position
peer RTT
timing pings
```

Architecture:

```txt
        Host
       / |  \
Listener Listener Listener
```

Listeners connect only to the Host.

This avoids full mesh overload.

```txt
80 devices full mesh: 3160 peer connections
80 devices host-star: 80 peer connections
```

### Mesh behavior

- Server remains source of truth
- Host browser becomes secondary timing reference
- Listeners compare their playback position to Host
- If drift is meaningful, listener gently nudges playbackRate

### Expected badges

Host:

```txt
⬡ 1 listener
```

Listener:

```txt
⬡ linked to host
```

If WebRTC fails, BeatSync still works using server time sync.

---

## Running Across Different Networks

### Best for your own devices: Tailscale

Install Tailscale on all your devices.

```txt
https://tailscale.com/download
```

Then open:

```txt
http://YOUR_TAILSCALE_IP:3000
```

Best sync quality outside LAN.

---

### Best for sharing a public link: Cloudflare Tunnel

Install:

```bash
# Windows
winget install Cloudflare.cloudflared

# Mac
brew install cloudflared
```

Run:

```bash
cloudflared tunnel --url http://localhost:3000
```

Cloudflare gives a temporary HTTPS URL:

```txt
https://something.trycloudflare.com
```

Share that link.

---

### Quick testing: ngrok

```bash
ngrok http 3000
```

Good for quick mobile testing, not ideal for long sessions.

---

## REST API

Read-only endpoints are available by default.

### Stats

```bash
curl http://localhost:3000/api/stats
```

### Queue

```bash
curl http://localhost:3000/api/queue
```

### History export

```bash
curl http://localhost:3000/api/export/history
```

### Storage info

```bash
curl http://localhost:3000/api/storage
```

---

## Protected REST Write Endpoints

Dangerous write actions are disabled unless `ADMIN_TOKEN` is set.

Start server with:

```bash
ADMIN_TOKEN=mysecret npm start
```

Skip via API:

```bash
curl -X POST http://localhost:3000/api/skip \
  -H "x-admin-token: mysecret"
```

Add via API:

```bash
curl -X POST http://localhost:3000/api/add \
  -H "Content-Type: application/json" \
  -H "x-admin-token: mysecret" \
  -d '{"url":"https://www.youtube.com/watch?v=VIDEO_ID"}'
```

If no `ADMIN_TOKEN` is set, these endpoints return:

```json
{
  "error": "REST control disabled. Set ADMIN_TOKEN to enable this endpoint."
}
```

---

## State Files

BeatSync stores data in local JSON files:

| File | Purpose |
|---|---|
| `queue.json` | Current queue |
| `history.json` | Recently played songs |
| `favorites.json` | Favorite song IDs |
| `ratings.json` | Song ratings |
| `song-stats.json` | Play count / last played |

Backup:

```bash
tar -czf beatsync-backup.tar.gz *.json audio/
```

---

## Audio Files

Downloaded files are stored in:

```txt
audio/
```

They are named by media ID:

```txt
dQw4w9WgXcQ.mp3
```

You can delete old files manually, but queued songs with missing files will be skipped on startup/playback.

---

## Troubleshooting

### No sound

Tap the page or press **Tap to Tune In**.

Mobile browsers require a user gesture before audio can play.

---

### Phone cannot open server

Make sure:

- phone and server are on same Wi-Fi, or use Tailscale / Cloudflare Tunnel
- Windows Firewall allows Node.js
- you are opening the LAN URL, not `localhost`

Correct:

```txt
http://192.168.x.x:3000
```

Wrong on phone:

```txt
http://localhost:3000
```

---

### yt-dlp not found

Check:

```bash
yt-dlp --version
```

If unavailable, install it using the prerequisite section above.

---

### Queue item appears but does not play

Check that the file exists:

```txt
audio/VIDEO_ID.mp3
```

If the file is missing, remove it from queue or re-add the song.

---

### Guests can see controls

Make sure your HTML host-only controls have:

```html
class="host-only"
```

The client hides `.host-only` for listeners.

---

### Mesh badge does not appear

Check:

1. `public/mesh.js` exists
2. `index.html` loads it after `client.js`

```html
<script src="client.js" defer></script>
<script src="mesh.js" defer></script>
```

3. `client.js` exposes the socket:

```js
window.beatSyncSocket = socket;
```

4. Header includes:

```html
<span class="mesh-badge" id="mesh-peers" style="display:none"></span>
```

If WebRTC cannot connect because of NAT/firewalls, server sync still works.

---

## Load Testing

### Socket load

```bash
npm install --save-dev socket.io-client
node tests/socket-load.js http://localhost:3000 80
```

### Browser/WebRTC load

```bash
npm install --save-dev playwright
npx playwright install chromium
node tests/mesh-load.js http://localhost:3000 20
```

Increase gradually:

```txt
10 → 25 → 50 → 80
```

---

## Practical Limits

| Use case | Recommended setup |
|---|---|
| 2–10 personal devices | LAN or Tailscale |
| 10–40 listeners | LAN / Tailscale / Cloudflare Tunnel |
| 40–80 listeners | Host laptop + server sync + capped host-star mesh |
| 80+ listeners | VPS recommended |

For 50–80 listeners:

```txt
Use a laptop/desktop as Host.
Keep it plugged in.
Use Chrome or Edge.
Avoid phone as Host.
```

---

## Security Notes

If exposing publicly:

- use Cloudflare Tunnel or HTTPS reverse proxy
- keep REST writes protected with `ADMIN_TOKEN`
- do not expose raw port 3000 without understanding the risk
- only Host can control playback through sockets

---

## Development Commands

```bash
npm start
```

Optional with auto-restart:

```bash
npm install -g nodemon
nodemon server.js
```

---

## Summary

BeatSync is now designed as:

```txt
Server:
  queue, audio files, host role, global timing

Host:
  controls music
  optional WebRTC reference peer

Listeners:
  read-only queue
  synced playback
  optional host-star mesh correction
```

Enjoy your synchronized private radio system.
```