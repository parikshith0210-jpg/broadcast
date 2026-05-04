// ═══════════════════════════════════════════════════════════════════════════════
// BeatSync TalkOver — Socket PCM Host Microphone Over Music
//
// Designed to work through Cloudflare Tunnel / remote networks.
// This does NOT use WebRTC for mic audio.
// It sends small PCM chunks through Socket.IO.
//
// Music playback is NOT paused, stopped, seeked, or modified.
// Voice is a separate overlay path.
// ═══════════════════════════════════════════════════════════════════════════════

class BeatSyncTalkOver {
  constructor(socket) {
    this.socket = socket;

    this.isHost = false;
    this.hostId = null;

    this.micStream = null;
    this.micEnabled = false;

    // Host capture nodes
    this.localMicSource = null;
    this.localProcessor = null;
    this.localSilentGain = null;
    this.localMicMeterTimer = null;
    this.localMicMeterAnalyser = null;

    // PCM relay config
    this.TARGET_SAMPLE_RATE = 16000;
    this.PROCESSOR_BUFFER_SIZE = 4096;
    this.seq = 0;

    // Listener playback nodes
    this.playbackProcessor = null;
    this.voiceGain = null;
    this.pcmQueue = [];
    this.pcmStarted = false;
    this.remoteSampleRate = 16000;
    this.underflowCount = 0;

    // Ducking
    this.DUCK_LEVEL = 0.35;
    this.DUCK_ATTACK = 0.15;
    this.DUCK_RELEASE = 0.7;

    this._bindSocket();
    this._createUI();

    if (this.socket.connected) {
      this.join();
    }
  }

  join() {
    this.socket.emit('voice:join');
  }

  // ─── Socket events ─────────────────────────────────────────────────────────
  _bindSocket() {
    this.socket.on('connect', () => {
      this.join();
    });

    this.socket.on('disconnect', () => {
      this._stopAll();
      this._updateUI();
    });

    this.socket.on('voice:host', ({ hostId, isHost }) => {
      this.hostId = hostId || null;
      this.isHost = !!isHost;

      console.log('[TalkOverPCM] role:', {
        hostId: this.hostId,
        isHost: this.isHost
      });

      this._updateUI();
    });

    // Host started mic PCM relay
    this.socket.on('voice-pcm:start', ({ hostId, sampleRate }) => {
      if (this.isHost) return;

      this.hostId = hostId || this.hostId;
      this.remoteSampleRate = Number(sampleRate) || 16000;

      console.log('[TalkOverPCM] start received:', {
        hostId,
        sampleRate: this.remoteSampleRate
      });

      this._startRemotePcmPlayback();
      this._showListenerStatus(true);
      this._duckMusicVolume();
    });

    // Listener receives PCM chunks
    this.socket.on('voice-pcm:chunk', ({ hostId, seq, sampleRate, pcm }) => {
      if (this.isHost) return;
      if (!pcm) return;

      if (hostId && this.hostId && hostId !== this.hostId) return;

      this._receivePcmChunk(pcm, Number(sampleRate) || this.remoteSampleRate, seq);
    });

    // Host stopped mic
    this.socket.on('voice-pcm:stop', () => {
      if (this.isHost) return;

      console.log('[TalkOverPCM] stop received');

      this._stopRemotePcmPlayback();
    });
  }

  // ─── UI ────────────────────────────────────────────────────────────────────
  _createUI() {
    if (document.getElementById('talkover-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'talkover-panel';
    panel.className = 'talkover-panel host-only';
    panel.style.display = 'none';

    panel.innerHTML = `
      <button id="talkover-btn" class="talkover-btn" type="button">
        🎙 Talk Over
      </button>
      <span id="talkover-status" class="talkover-status"></span>
    `;

    const nowCard = document.getElementById('now-playing-card');

    if (nowCard && nowCard.parentNode) {
      nowCard.parentNode.insertBefore(panel, nowCard.nextSibling);
    } else {
      document.body.appendChild(panel);
    }

    const btn = document.getElementById('talkover-btn');

    btn.addEventListener('click', () => {
      if (this.micEnabled) {
        this.stopMic();
      } else {
        this.startMic();
      }
    });
  }

  _updateUI() {
    const panel = document.getElementById('talkover-panel');
    const btn = document.getElementById('talkover-btn');

    if (panel) {
      panel.style.display = this.isHost ? 'flex' : 'none';
    }

    if (btn) {
      btn.textContent = this.micEnabled
        ? '🔴 Stop Mic'
        : '🎙 Talk Over';

      btn.classList.toggle('live', this.micEnabled);
    }
  }

  _setHostStatus(text) {
    const el = document.getElementById('talkover-status');
    if (el) el.textContent = text || '';
  }

  _showListenerStatus(active) {
    let el = document.getElementById('listener-voice-status');

    if (!el) {
      el = document.createElement('div');
      el.id = 'listener-voice-status';
      el.className = 'listener-voice-status';

      const guestStatus = document.getElementById('guest-status');

      if (guestStatus && guestStatus.parentNode) {
        guestStatus.parentNode.insertBefore(el, guestStatus.nextSibling);
      } else {
        document.body.appendChild(el);
      }
    }

    if (active) {
      el.innerHTML = `<span class="voice-live-badge">🎙 Host is speaking</span>`;
      el.style.display = '';
    } else {
      el.innerHTML = '';
      el.style.display = 'none';
    }
  }

  // ─── Host mic capture ──────────────────────────────────────────────────────
  async startMic() {
    if (!this.isHost) return;

    if (!navigator.mediaDevices?.getUserMedia) {
      this._setHostStatus('Mic not supported');

      if (typeof showStatus === 'function') {
        showStatus('error', 'Microphone not supported in this browser');
      }

      return;
    }

    try {
      const ctx = this._ensureAudioContext();

      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000
        },
        video: false
      });

      const tracks = this.micStream.getAudioTracks();

      console.log('[TalkOverPCM] Mic tracks:', tracks.map(t => ({
        label: t.label,
        enabled: t.enabled,
        muted: t.muted,
        readyState: t.readyState
      })));

      this.localMicSource = ctx.createMediaStreamSource(this.micStream);

      this.localProcessor = ctx.createScriptProcessor(
        this.PROCESSOR_BUFFER_SIZE,
        1,
        1
      );

      // Silent gain keeps ScriptProcessor alive without feeding mic to speakers.
      this.localSilentGain = ctx.createGain();
      this.localSilentGain.gain.value = 0;

      this.localMicSource.connect(this.localProcessor);
      this.localProcessor.connect(this.localSilentGain);
      this.localSilentGain.connect(ctx.destination);

      this.seq = 0;
      this.micEnabled = true;

      this.localProcessor.onaudioprocess = (event) => {
        if (!this.micEnabled) return;

        const input = event.inputBuffer.getChannelData(0);

        const downsampled = this._downsampleFloat32(
          input,
          ctx.sampleRate,
          this.TARGET_SAMPLE_RATE
        );

        const pcm16 = this._floatTo16BitPCM(downsampled);

        // Skip completely silent chunks? No — send all chunks for stable playback.
        this.socket.emit('voice-pcm:chunk', {
          seq: this.seq++,
          sampleRate: this.TARGET_SAMPLE_RATE,
          pcm: pcm16.buffer
        });
      };

      this._startLocalMicMeter();

      this.socket.emit('voice-pcm:start', {
        sampleRate: this.TARGET_SAMPLE_RATE
      });

      this._updateUI();
      this._setHostStatus('Mic live via Socket relay');

      console.log('[TalkOverPCM] Mic live via Socket.IO PCM relay');
    } catch (err) {
      console.error('[TalkOverPCM] Mic failed:', err);

      this.micEnabled = false;
      this._updateUI();
      this._setHostStatus('');

      if (typeof showStatus === 'function') {
        showStatus('error', 'Microphone permission denied or unavailable');
      }

      this._stopLocalMic();
    }
  }

  stopMic() {
    if (!this.isHost) return;

    this.micEnabled = false;

    this.socket.emit('voice-pcm:stop');

    this._stopLocalMic();

    this._updateUI();
    this._setHostStatus('');

    console.log('[TalkOverPCM] Mic stopped');
  }

  _stopLocalMic() {
    if (this.localProcessor) {
      try {
        this.localProcessor.disconnect();
      } catch {}
      this.localProcessor.onaudioprocess = null;
      this.localProcessor = null;
    }

    if (this.localMicSource) {
      try {
        this.localMicSource.disconnect();
      } catch {}
      this.localMicSource = null;
    }

    if (this.localSilentGain) {
      try {
        this.localSilentGain.disconnect();
      } catch {}
      this.localSilentGain = null;
    }

    if (this.localMicMeterTimer) {
      clearInterval(this.localMicMeterTimer);
      this.localMicMeterTimer = null;
    }

    if (this.localMicMeterAnalyser) {
      try {
        this.localMicMeterAnalyser.disconnect();
      } catch {}
      this.localMicMeterAnalyser = null;
    }

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
    }

    this.micStream = null;
  }

  _startLocalMicMeter() {
    const ctx = this._ensureAudioContext();

    if (!ctx || !this.micStream) return;

    try {
      const source = ctx.createMediaStreamSource(this.micStream);
      const analyser = ctx.createAnalyser();

      analyser.fftSize = 512;
      source.connect(analyser);

      this.localMicMeterAnalyser = analyser;

      const data = new Uint8Array(analyser.frequencyBinCount);

      if (this.localMicMeterTimer) {
        clearInterval(this.localMicMeterTimer);
      }

      this.localMicMeterTimer = setInterval(() => {
        analyser.getByteFrequencyData(data);

        const avg = data.reduce((sum, value) => sum + value, 0) / data.length;

        if (avg > 5) {
          console.log(`[TalkOverPCM] Host mic level=${avg.toFixed(1)}`);
        }
      }, 1000);
    } catch (err) {
      console.warn('[TalkOverPCM] Local mic meter failed:', err.message);
    }
  }

  // ─── Listener playback ─────────────────────────────────────────────────────
  _startRemotePcmPlayback() {
    this._stopRemotePcmPlayback();

    const ctx = this._ensureAudioContext();

    this.pcmQueue = [];
    this.pcmStarted = true;
    this.underflowCount = 0;

    this.voiceGain = ctx.createGain();
    this.voiceGain.gain.value = 1.5;

    this.playbackProcessor = ctx.createScriptProcessor(4096, 0, 1);

    this.playbackProcessor.onaudioprocess = (event) => {
      const output = event.outputBuffer.getChannelData(0);

      let i = 0;

      while (i < output.length) {
        if (!this.pcmQueue.length) {
          // Underflow: output silence.
          while (i < output.length) {
            output[i++] = 0;
          }

          this.underflowCount++;
          return;
        }

        const chunk = this.pcmQueue[0];

        const needed = output.length - i;
        const available = chunk.length;

        if (available <= needed) {
          output.set(chunk, i);
          i += available;
          this.pcmQueue.shift();
        } else {
          output.set(chunk.subarray(0, needed), i);
          this.pcmQueue[0] = chunk.subarray(needed);
          i += needed;
        }
      }
    };

    this.playbackProcessor.connect(this.voiceGain);
    this.voiceGain.connect(ctx.destination);

    this._showListenerStatus(true);
    this._duckMusicVolume();

    console.log('[TalkOverPCM] Remote PCM playback started');
  }

  _receiveVoiceChunk(chunk, sampleRate, seq) {
    if (!this.pcmStarted) {
      this._startRemotePcmPlayback();
    }

    const int16 = this._toInt16Array(chunk);

    if (!int16 || !int16.length) return;

    const float32 = this._int16ToFloat32(int16);

    const resampled = sampleRate === this._ensureAudioContext().sampleRate
      ? float32
      : this._upsampleFloat32(
          float32,
          sampleRate,
          this._ensureAudioContext().sampleRate
        );

    this.pcmQueue.push(resampled);

    // Prevent unlimited buffering.
    // Roughly cap to ~2 seconds.
    if (this.pcmQueue.length > 50) {
      this.pcmQueue.splice(0, this.pcmQueue.length - 50);
    }
  }

  _stopRemotePcmPlayback() {
    this._showListenerStatus(false);
    this._restoreMusicVolume();

    this.pcmStarted = false;
    this.pcmQueue = [];

    if (this.playbackProcessor) {
      try {
        this.playbackProcessor.disconnect();
      } catch {}
      this.playbackProcessor.onaudioprocess = null;
      this.playbackProcessor = null;
    }

    if (this.voiceGain) {
      try {
        this.voiceGain.disconnect();
      } catch {}
      this.voiceGain = null;
    }
  }

  // ─── Ducking ───────────────────────────────────────────────────────────────
  _duckMusicVolume() {
    const ctx = window.audioCtx;
    const gain = window.masterGain;
    const vol = Number(window.remoteVolume ?? 1);

    if (!ctx || !gain) return;

    try {
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setTargetAtTime(0.35 * vol, ctx.currentTime, 0.2);
    } catch {}
  }

  _restoreMusicVolume() {
    const ctx = window.audioCtx;
    const gain = window.masterGain;
    const vol = Number(window.remoteVolume ?? 1);

    if (!ctx || !gain) return;

    try {
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setTargetAtTime(vol, ctx.currentTime, 0.7);
    } catch {}
  }

  _showListenerStatus(active) {
    let el = document.getElementById('listener-voice-status');

    if (!el) {
      el = document.createElement('div');
      el.id = 'listener-voice-status';
      el.className = 'listener-voice-status';

      const guestStatus = document.getElementById('guest-status');

      if (guestStatus && guestStatus.parentNode) {
        guestStatus.parentNode.insertBefore(el, guestStatus.nextSibling);
      } else {
        document.body.appendChild(el);
      }
    }

    if (active) {
      el.innerHTML = `<span class="voice-live-badge">🎙 Host is speaking</span>`;
      el.style.display = '';
    } else {
      el.innerHTML = '';
      el.style.display = 'none';
    }
  }

  _stopAll() {
    this.stopMic();
    this._stopRemotePcmPlayback();
  }

  // ─── Audio conversion helpers ─────────────────────────────────────────────
  _ensureAudioContext() {
    if (window.audioCtx) return window.audioCtx;

    if (typeof ensureAudio === 'function') {
      return ensureAudio();
    }

    return null;
  }

  _downsampleFloat32(input, inputRate, outputRate) {
    if (outputRate === inputRate) return input;

    const ratio = inputRate / outputRate;
    const outputLength = Math.floor(input.length / ratio);
    const output = new Float32Array(outputLength);

    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.floor((i + 1) * ratio);

      let sum = 0;
      let count = 0;

      for (let j = start; j < end && j < input.length; j++) {
        sum += input[j];
        count++;
      }

      output[i] = count ? sum / count : 0;
    }

    return output;
  }

  _upsampleFloat32(input, inputRate, outputRate) {
    if (outputRate === inputRate) return input;

    const ratio = outputRate / inputRate;
    const outputLength = Math.floor(input.length * ratio);
    const output = new Float32Array(outputLength);

    for (let i = 0; i < outputLength; i++) {
      const srcIndex = i / ratio;
      const i0 = Math.floor(srcIndex);
      const i1 = Math.min(i0 + 1, input.length - 1);
      const frac = srcIndex - i0;

      output[i] = input[i0] * (1 - frac) + input[i1] * frac;
    }

    return output;
  }

  _floatTo16BitPCM(input) {
    const output = new Int16Array(input.length);

    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      output[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }

    return output;
  }

  _int16ToFloat32(input) {
    const output = new Float32Array(input.length);

    for (let i = 0; i < input.length; i++) {
      output[i] = input[i] / 32768;
    }

    return output;
  }

  _toInt16Array(chunk) {
    if (chunk instanceof ArrayBuffer) {
      return new Int16Array(chunk);
    }

    if (ArrayBuffer.isView(chunk)) {
      return new Int16Array(chunk.buffer);
    }

    // Socket.IO may deserialize binary as object in rare cases.
    if (chunk?.data && Array.isArray(chunk.data)) {
      return new Int16Array(Uint8Array.from(chunk.data).buffer);
    }

    return null;
  }
}

// ─── Init ─────────────────────────────────────────────────────────────────────
window.addEventListener('load', () => {
  if (!window.beatSyncSocket) {
    console.warn('[TalkOverPCM] Missing window.beatSyncSocket');
    return;
  }

  window.beatSyncTalkOver = new BeatSyncTalkOver(window.beatSyncSocket);

  console.log('[TalkOverPCM] Ready');
});