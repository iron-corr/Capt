export const IS_ANDROID = /Android/i.test(navigator.userAgent || '');
export const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

const MODE_STORAGE_KEY = 'capt_voice_mode_v1';

/**
 * Voice capture modes:
 * - 'live': Dedicated SpeechRecognition (no MediaRecorder mic contention on Android Chrome -> instant live transcription)
 * - 'audio_ai': Dedicated MediaRecorder audio + live RMS waveform -> automatic on-device Whisper transcription on Stop
 * - 'both': Desktop only — simultaneous MediaRecorder + SpeechRecognition
 */
export function hasBrowserSpeechApi() {
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

export function getDefaultVoiceMode() {
  const saved = localStorage.getItem(MODE_STORAGE_KEY);
  if (saved === 'live' || saved === 'audio_ai' || saved === 'both') {
    if (saved === 'live' && !hasBrowserSpeechApi()) return 'audio_ai';
    if (saved === 'both' && IS_MOBILE) return hasBrowserSpeechApi() ? 'live' : 'audio_ai';
    return saved;
  }
  if (IS_MOBILE) {
    // On Android/Galaxy S26 Chrome, dedicated SpeechRecognition gives instant zero-conflict live transcription
    return hasBrowserSpeechApi() ? 'live' : 'audio_ai';
  }
  return hasBrowserSpeechApi() ? 'both' : 'audio_ai';
}

export function setSavedVoiceMode(mode) {
  localStorage.setItem(MODE_STORAGE_KEY, mode);
}

export class VoiceRecorderController {
  constructor(callbacks = {}) {
    this.onUpdate = callbacks.onUpdate || (() => {});
    this.mode = callbacks.mode || getDefaultVoiceMode();

    this.mediaStream = null;
    this.mediaRecorder = null;
    this.audioContext = null;
    this.analyser = null;
    this.chunks = [];
    this.recognition = null;
    this.rafId = null;
    this.timerId = null;
    this.pulseTimer = null;
    this.restartTimer = null;

    this.isRecording = false;
    this.startTime = 0;
    this.elapsedMs = 0;
    this.committedTranscript = '';
    this.sessionTranscript = '';
    this.waveform = new Array(36).fill(0.08);
    this.statusHint = '';
    this.error = null;
    this.liveSpeechDisabled = false;
    this.lastSpeechActivity = 0;
  }

  get fullTranscript() {
    return [this.committedTranscript.trim(), this.sessionTranscript.trim()]
      .filter(Boolean)
      .join(' ');
  }

  emit() {
    this.onUpdate({
      isRecording: this.isRecording,
      mode: this.mode,
      elapsedMs: this.elapsedMs,
      transcript: this.fullTranscript,
      waveform: this.waveform,
      statusHint: this.statusHint,
      error: this.error,
      liveSpeechDisabled: this.liveSpeechDisabled
    });
  }

  async start() {
    if (this.isRecording) return;
    this.chunks = [];
    this.committedTranscript = '';
    this.sessionTranscript = '';
    this.waveform = new Array(36).fill(0.08);
    this.error = null;
    this.elapsedMs = 0;
    this.liveSpeechDisabled = false;
    this.lastSpeechActivity = 0;

    const wantsAudio = this.mode === 'audio_ai' || this.mode === 'both';
    const wantsLiveSpeech = (this.mode === 'live' || this.mode === 'both') && hasBrowserSpeechApi();

    try {
      if (wantsAudio) {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('Microphone requires HTTPS (like GitHub Pages or localhost).');
        }
        this.mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        const mimeType = this.pickMimeType();
        this.mediaRecorder = mimeType
          ? new MediaRecorder(this.mediaStream, { mimeType })
          : new MediaRecorder(this.mediaStream);
        this.mediaRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) this.chunks.push(e.data);
        };
        this.mediaRecorder.start(250);
        this.setupAnalyser(this.mediaStream);
      }

      this.isRecording = true;
      this.startTime = Date.now();
      this.startTimer();

      if (wantsLiveSpeech) {
        this.statusHint = 'Listening — speak now…';
        this.startSpeechRecognition();
        if (!wantsAudio) {
          this.startSpeechPulseWaveform();
        }
      } else {
        this.statusHint = 'Recording clean audio — will auto-transcribe on Stop';
      }

      this.emit();
    } catch (err) {
      this.cleanup();
      this.error = err?.message || 'Microphone access denied.';
      this.statusHint = '';
      this.emit();
      throw err;
    }
  }

  pickMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus'
    ];
    return candidates.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  }

  setupAnalyser(stream) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.audioContext = new AudioCtx();
      const source = this.audioContext.createMediaStreamSource(stream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      const data = new Uint8Array(this.analyser.fftSize);
      let lastPush = 0;

      const tick = (now) => {
        if (!this.isRecording || !this.analyser) return;
        if (now - lastPush >= 48) {
          lastPush = now;
          this.analyser.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            const norm = (data[i] - 128) / 128;
            sumSq += norm * norm;
          }
          const rms = Math.sqrt(sumSq / data.length);
          const level = Math.min(1, Math.max(0.08, rms * 3.8));
          this.waveform = [...this.waveform.slice(1), level];
          this.emit();
        }
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    } catch {}
  }

  // Smooth visual pulse when running dedicated Live Dictation (without holding getUserMedia on Android)
  startSpeechPulseWaveform() {
    clearInterval(this.pulseTimer);
    this.pulseTimer = setInterval(() => {
      if (!this.isRecording) return;
      const speaking = Date.now() - this.lastSpeechActivity < 650;
      const bar = speaking
        ? 0.25 + Math.random() * 0.72
        : 0.1 + Math.random() * 0.12;
      this.waveform = [...this.waveform.slice(1), bar];
      this.emit();
    }, 85);
  }

  startTimer() {
    clearInterval(this.timerId);
    this.timerId = setInterval(() => {
      if (!this.isRecording) return;
      this.elapsedMs = Date.now() - this.startTime;
      this.emit();
    }, 120);
  }

  startSpeechRecognition() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      this.liveSpeechDisabled = true;
      this.statusHint = 'Live dictation unavailable — switch to Audio + AI mode';
      this.emit();
      return;
    }

    const launchSession = () => {
      if (!this.isRecording || this.liveSpeechDisabled) return;
      try {
        const rec = new SpeechRec();
        // Critical Android Chrome fix: continuous=false + clean restart prevents duplicated phrases
        rec.continuous = !IS_ANDROID;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        rec.lang = navigator.language || 'en-US';
        this.recognition = rec;

        rec.onstart = () => {
          if (!this.isRecording) return;
          this.statusHint = 'Live transcribing…';
          this.emit();
        };

        rec.onspeechstart = () => {
          this.lastSpeechActivity = Date.now();
        };

        rec.onresult = (event) => {
          this.lastSpeechActivity = Date.now();
          let built = '';
          for (let i = 0; i < event.results.length; i++) {
            built += (event.results[i][0]?.transcript || '') + ' ';
          }
          this.sessionTranscript = built.trim();
          this.statusHint = 'Live transcribing…';
          this.emit();
        };

        rec.onerror = (event) => {
          if (!this.isRecording) return;
          if (event.error === 'no-speech' || event.error === 'aborted') {
            return; // Normal pause — onend will restart cleanly
          }
          const fatal = ['network', 'not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'];
          if (fatal.includes(event.error)) {
            this.liveSpeechDisabled = true;
            if (this.mode === 'both') {
              this.statusHint = 'Recording audio — will auto-transcribe on Stop';
            } else {
              this.error = `Speech recognition error (${event.error}). Try switching to Audio + AI mode.`;
              this.statusHint = '';
            }
            this.emit();
          }
        };

        rec.onend = () => {
          if (this.sessionTranscript.trim()) {
            this.committedTranscript = [this.committedTranscript.trim(), this.sessionTranscript.trim()]
              .filter(Boolean)
              .join(' ');
            this.sessionTranscript = '';
          }
          if (!this.isRecording || this.liveSpeechDisabled) return;
          clearTimeout(this.restartTimer);
          this.restartTimer = setTimeout(() => {
            if (this.isRecording && !this.liveSpeechDisabled) launchSession();
          }, IS_ANDROID ? 120 : 220);
        };

        rec.start();
      } catch (err) {
        this.liveSpeechDisabled = true;
        this.error = err?.message || 'Could not start speech recognition. Try Audio + AI mode.';
        this.emit();
      }
    };

    launchSession();
  }

  async stop() {
    if (!this.isRecording) {
      return { blob: null, durationMs: this.elapsedMs, transcript: this.fullTranscript };
    }
    this.isRecording = false;
    const durationMs = Math.max(200, Date.now() - this.startTime);
    this.elapsedMs = durationMs;
    clearInterval(this.timerId);
    clearInterval(this.pulseTimer);
    clearTimeout(this.restartTimer);
    cancelAnimationFrame(this.rafId);

    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.stop();
      } catch {}
    }

    const blob = await new Promise((resolve) => {
      if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
        resolve(this.chunks.length ? new Blob(this.chunks, { type: this.chunks[0].type || 'audio/webm' }) : null);
        return;
      }
      this.mediaRecorder.onstop = () => {
        const mime = this.mediaRecorder?.mimeType || this.chunks[0]?.type || 'audio/webm';
        resolve(this.chunks.length ? new Blob(this.chunks, { type: mime }) : null);
      };
      try {
        this.mediaRecorder.stop();
      } catch {
        resolve(null);
      }
    });

    const finalTranscript = this.fullTranscript;
    this.cleanup();
    this.statusHint = '';
    this.emit();

    return {
      blob,
      durationMs,
      transcript: finalTranscript
    };
  }

  cancel() {
    this.isRecording = false;
    this.cleanup();
    this.chunks = [];
    this.committedTranscript = '';
    this.sessionTranscript = '';
    this.elapsedMs = 0;
    this.statusHint = '';
    this.error = null;
    this.liveSpeechDisabled = false;
    this.emit();
  }

  cleanup() {
    clearInterval(this.timerId);
    clearInterval(this.pulseTimer);
    clearTimeout(this.restartTimer);
    cancelAnimationFrame(this.rafId);
    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.abort();
      } catch {}
      this.recognition = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }
    if (this.audioContext) {
      try {
        this.audioContext.close();
      } catch {}
      this.audioContext = null;
    }
    this.analyser = null;
    this.mediaRecorder = null;
  }
}

export class AudioPlaybackController {
  constructor(onChange = () => {}) {
    this.onChange = onChange;
    this.audio = new Audio();
    this.activeAudioId = null;
    this.objectUrl = null;
    this.isPlaying = false;
    this.positionMs = 0;
    this.durationMs = 0;

    this.audio.addEventListener('timeupdate', () => {
      this.positionMs = Math.round((this.audio.currentTime || 0) * 1000);
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        this.durationMs = Math.round(this.audio.duration * 1000);
      }
      this.emit();
    });
    this.audio.addEventListener('ended', () => {
      this.isPlaying = false;
      this.positionMs = 0;
      this.emit();
    });
    this.audio.addEventListener('pause', () => {
      this.isPlaying = false;
      this.emit();
    });
    this.audio.addEventListener('play', () => {
      this.isPlaying = true;
      this.emit();
    });
  }

  emit() {
    this.onChange({
      activeAudioId: this.activeAudioId,
      isPlaying: this.isPlaying,
      positionMs: this.positionMs,
      durationMs: this.durationMs
    });
  }

  async toggle(audioId, blob, fallbackDurationMs = 0) {
    if (!blob) return;
    if (this.activeAudioId === audioId) {
      if (this.isPlaying) {
        this.audio.pause();
      } else {
        await this.audio.play().catch(() => {});
      }
      return;
    }

    this.stop();
    this.activeAudioId = audioId;
    this.durationMs = fallbackDurationMs || 0;
    this.objectUrl = URL.createObjectURL(blob);
    this.audio.src = this.objectUrl;
    await this.audio.play().catch(() => {});
    this.emit();
  }

  seek(fraction) {
    const dur = Number.isFinite(this.audio.duration) && this.audio.duration > 0
      ? this.audio.duration
      : this.durationMs / 1000;
    if (!dur) return;
    this.audio.currentTime = Math.max(0, Math.min(dur, dur * fraction));
    this.emit();
  }

  stop() {
    try {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    } catch {}
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.activeAudioId = null;
    this.isPlaying = false;
    this.positionMs = 0;
    this.durationMs = 0;
    this.emit();
  }
}
