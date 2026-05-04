// ═══════════════════════════════════════════════════════════════════════════════
// BeatSync Mesh — Host-Star WebRTC Timing Layer
//
// Purpose:
//   - Adds browser-to-browser timing correction.
//   - Server remains source of truth for queue/audio/state.
//   - Host browser becomes the peer timing reference.
//   - Listeners connect ONLY to host, not to each other.
//
// Topology:
//   Host ← Listener 1
//   Host ← Listener 2
//   Host ← Listener 3
//
// This avoids full-mesh explosion:
//   80 listeners full mesh  = 3160 WebRTC connections
//   80 listeners host-star  = 80 WebRTC connections
// ═══════════════════════════════════════════════════════════════════════════════

class BeatSyncHostStarMesh {
  constructor(socket) {
    this.socket = socket;

    this.hostId = null;
    this.isHost = false;

    this.peers = new Map();        // peerId -> RTCPeerConnection
    this.channels = new Map();     // peerId -> RTCDataChannel
    this.peerStats = new Map();    // peerId -> { rtt }
    this.pendingPings = new Map(); // pingId -> { peerId, t0 }

    // Safety cap. If you want a safer party mode, set this to 30 or 40.
    this.MAX_HOST_PEERS = 40;

    // STUN + TURN.
    // STUN gives direct peer-to-peer whenever possible.
    // TURN is fallback for strict NAT / mobile networks.
    this.iceConfig = {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },

        {
          urls: 'turn:openrelay.metered.ca:80',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:openrelay.metered.ca:443',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        }
      ]
    };

    this._bindSocket();
    this._startLoops();

    // If mesh.js loads after the socket already connected.
    if (this.socket.connected) {
      this.join();
    }
  }

  join() {
    this.socket.emit('mesh:join');
  }

  // ─── Socket Signaling ──────────────────────────────────────────────────────
  _bindSocket() {
    this.socket.on('connect', () => {
      console.log('[Mesh] Socket connected, joining host-star mesh...');
      this.join();
    });

    this.socket.on('disconnect', () => {
      console.log('[Mesh] Socket disconnected, destroying mesh');
      this._destroyPeers();
      this._updateBadge();
    });

    this.socket.on('mesh:host', async ({ hostId, isHost }) => {
      const previousHost = this.hostId;

      this.hostId = hostId || null;
      this.isHost = !!isHost;

      console.log(`[Mesh] host=${this.hostId || 'none'} isHost=${this.isHost}`);

      // If host changed, reset all WebRTC peer state.
      if (previousHost && previousHost !== this.hostId) {
        this._destroyPeers();
      }

      // Host does not initiate connections.
      // Listeners connect only to host.
      if (!this.isHost && this.hostId && this.hostId !== this.socket.id) {
        await this._connectToHost();
      }

      this._updateBadge();
    });

    this.socket.on('mesh:offer', async ({ from, offer }) => {
      if (!this.isHost) return;
      if (!from || !offer) return;

      // Host safety cap.
      const currentPeerLoad = Math.max(this.peers.size, this.channels.size);

      if (currentPeerLoad >= this.MAX_HOST_PEERS) {
        console.warn(`[Mesh] Rejecting offer from ${from}: host peer cap reached`);
        return;
      }

      try {
        const pc = this._getOrCreatePeer(from, false);

        await pc.setRemoteDescription(offer);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        this.socket.emit('mesh:answer', {
          to: from,
          answer
        });
      } catch (err) {
        console.warn('[Mesh] Failed handling offer:', err.message);
      }
    });

    this.socket.on('mesh:answer', async ({ from, answer }) => {
      const pc = this.peers.get(from);

      if (!pc || !answer) return;

      try {
        await pc.setRemoteDescription(answer);
      } catch (err) {
        console.warn('[Mesh] Failed handling answer:', err.message);
      }
    });

    this.socket.on('mesh:ice', async ({ from, candidate }) => {
      const pc = this.peers.get(from);

      if (!pc || !candidate) return;

      try {
        await pc.addIceCandidate(candidate);
      } catch (err) {
        console.warn('[Mesh] ICE add failed:', err.message);
      }
    });

    this.socket.on('mesh:peer-left', (peerId) => {
      this._removePeer(peerId);
    });
  }

  // ─── Host-Star Connection Creation ─────────────────────────────────────────
  async _connectToHost() {
    if (!this.hostId) return;
    if (this.peers.has(this.hostId)) return;

    console.log(`[Mesh] Listener connecting to host ${this.hostId}`);

    try {
      const pc = this._getOrCreatePeer(this.hostId, true);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      this.socket.emit('mesh:offer', {
        to: this.hostId,
        offer
      });
    } catch (err) {
      console.warn('[Mesh] Failed connecting to host:', err.message);
    }
  }

  _getOrCreatePeer(peerId, initiator) {
    if (this.peers.has(peerId)) {
      return this.peers.get(peerId);
    }

    const pc = new RTCPeerConnection(this.iceConfig);

    this.peers.set(peerId, pc);

    pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;

      this.socket.emit('mesh:ice', {
        to: peerId,
        candidate
      });
    };

    pc.onconnectionstatechange = () => {
      console.log(`[Mesh] ${peerId} → ${pc.connectionState}`);

      if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'closed' ||
        pc.connectionState === 'disconnected'
      ) {
        this._removePeer(peerId);
      }

      this._updateBadge();
    };

    pc.ondatachannel = ({ channel }) => {
      this._setupChannel(peerId, channel);
    };

    if (initiator) {
      const channel = pc.createDataChannel('beatsync-host-star', {
        ordered: false,
        maxRetransmits: 0
      });

      this._setupChannel(peerId, channel);
    }

    return pc;
  }

  // ─── DataChannel ───────────────────────────────────────────────────────────
  _setupChannel(peerId, channel) {
    channel.onopen = () => {
      console.log(`[Mesh] DataChannel open: ${peerId}`);

      this.channels.set(peerId, channel);
      this._sendPing(peerId);
      this._updateBadge();
    };

    channel.onclose = () => {
      console.log(`[Mesh] DataChannel closed: ${peerId}`);

      this.channels.delete(peerId);
      this._updateBadge();
    };

    channel.onerror = (err) => {
      console.warn(`[Mesh] DataChannel error ${peerId}:`, err);
    };

    channel.onmessage = (event) => {
      this._handleMessage(peerId, event.data);
    };
  }

  _handleMessage(peerId, raw) {
    let msg;

    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'ping') {
      this._send(peerId, {
        type: 'pong',
        id: msg.id
      });

      return;
    }

    if (msg.type === 'pong') {
      const pending = this.pendingPings.get(msg.id);

      if (!pending) return;

      const rtt = performance.now() - pending.t0;

      this.pendingPings.delete(msg.id);

      this.peerStats.set(peerId, {
        ...(this.peerStats.get(peerId) || {}),
        rtt
      });

      return;
    }

    // Host sends snapshots. Listeners consume them.
    if (msg.type === 'host-position') {
      if (this.isHost) return;

      const stat = this.peerStats.get(peerId);
      const rtt = stat?.rtt || 0;

      // Estimate peer-to-peer one-way delay.
      const adjustedPositionSec =
        Number(msg.positionSec || 0) + (rtt / 2 / 1000);

      if (typeof window.onHostMeshPosition === 'function') {
        window.onHostMeshPosition({
          hostId: peerId,
          songId: msg.songId,
          startTime: msg.startTime,
          positionSec: adjustedPositionSec,
          rtt
        });
      }
    }
  }

  _send(peerId, msg) {
    const channel = this.channels.get(peerId);

    if (!channel || channel.readyState !== 'open') return;

    try {
      channel.send(JSON.stringify(msg));
    } catch {}
  }

  _broadcast(msg) {
    for (const [, channel] of this.channels) {
      if (channel.readyState !== 'open') continue;

      try {
        channel.send(JSON.stringify(msg));
      } catch {}
    }
  }

  _sendPing(peerId) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    this.pendingPings.set(id, {
      peerId,
      t0: performance.now()
    });

    this._send(peerId, {
      type: 'ping',
      id
    });
  }

  _broadcastHostPosition() {
    if (!this.isHost) return;

    if (typeof window.getBeatSyncSnapshot !== 'function') return;

    const snap = window.getBeatSyncSnapshot();

    if (!snap) return;

    this._broadcast({
      type: 'host-position',
      songId: snap.songId,
      startTime: snap.startTime,
      positionSec: snap.positionSec,
      sentAt: Date.now()
    });
  }

  // ─── Loops ─────────────────────────────────────────────────────────────────
  _startLoops() {
    this.pingTimer = setInterval(() => {
      for (const peerId of this.channels.keys()) {
        this._sendPing(peerId);
      }
    }, 5000);

    this.positionTimer = setInterval(() => {
      this._broadcastHostPosition();
    }, 1000);
  }

  _removePeer(peerId) {
    const pc = this.peers.get(peerId);

    if (pc) {
      try {
        pc.close();
      } catch {}
    }

    this.peers.delete(peerId);
    this.channels.delete(peerId);
    this.peerStats.delete(peerId);

    this._updateBadge();
  }

  _destroyPeers() {
    for (const pc of this.peers.values()) {
      try {
        pc.close();
      } catch {}
    }

    this.peers.clear();
    this.channels.clear();
    this.peerStats.clear();
    this.pendingPings.clear();

    this._updateBadge();
  }

  _updateBadge() {
    const el = document.getElementById('mesh-peers');

    if (!el) return;

    const count = this.channels.size;

    if (!count) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }

    el.style.display = 'inline-flex';

    if (this.isHost) {
      el.textContent = `⬡ ${count} listener${count === 1 ? '' : 's'}`;
    } else {
      el.textContent = `⬡ linked to host`;
    }
  }

  destroy() {
    clearInterval(this.pingTimer);
    clearInterval(this.positionTimer);

    this._destroyPeers();
  }
}

// ─── Init ─────────────────────────────────────────────────────────────────────
window.addEventListener('load', () => {
  if (!window.beatSyncSocket) {
    console.warn('[Mesh] Missing window.beatSyncSocket. Add window.beatSyncSocket = socket in client.js');
    return;
  }

  window.beatSyncMesh = new BeatSyncHostStarMesh(window.beatSyncSocket);

  console.log('[Mesh] Host-star mesh ready');
});