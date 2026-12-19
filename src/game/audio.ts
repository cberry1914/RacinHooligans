/** All audio is generated in the browser with Web Audio: no sample files are needed. */
export class GameAudio {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private musicGain!: GainNode;
  private sfxGain!: GainNode;
  private engineGain!: GainNode;
  private engineFilter!: BiquadFilterNode;
  private engineOsc1!: OscillatorNode;
  private engineOsc2!: OscillatorNode;
  private skidGain!: GainNode;
  private noiseBuffer!: AudioBuffer;
  private musicTimer: number | null = null;
  private step = 0;
  private nextNoteTime = 0;
  private musicVol = 0.35;
  private sfxVol = 0.65;
  private engineTarget = 0;
  private skidTarget = 0;
  private unlocked = false;

  get ready(): boolean { return this.unlocked && !!this.ctx; }

  unlock(): void {
    if (this.unlocked) {
      if (this.ctx?.state === 'suspended') void this.ctx.resume();
      return;
    }
    try {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      this.ctx = ctx;
      this.master = ctx.createGain(); this.master.gain.value = 0.9; this.master.connect(ctx.destination);
      this.musicGain = ctx.createGain(); this.musicGain.gain.value = this.musicVol * 0.55; this.musicGain.connect(this.master);
      this.sfxGain = ctx.createGain(); this.sfxGain.gain.value = this.sfxVol; this.sfxGain.connect(this.master);

      // Noise source buffer used for skids and percussion.
      const len = Math.floor(ctx.sampleRate * 1.2);
      this.noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = this.noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

      // Engine: two oscillators into a low-pass filter.
      this.engineGain = ctx.createGain(); this.engineGain.gain.value = 0;
      this.engineFilter = ctx.createBiquadFilter(); this.engineFilter.type = 'lowpass'; this.engineFilter.frequency.value = 480; this.engineFilter.Q.value = 1.2;
      this.engineOsc1 = ctx.createOscillator(); this.engineOsc1.type = 'sawtooth'; this.engineOsc1.frequency.value = 62;
      this.engineOsc2 = ctx.createOscillator(); this.engineOsc2.type = 'square'; this.engineOsc2.frequency.value = 31;
      const g2 = ctx.createGain(); g2.gain.value = 0.55;
      this.engineOsc1.connect(this.engineFilter); this.engineOsc2.connect(g2); g2.connect(this.engineFilter);
      this.engineFilter.connect(this.engineGain); this.engineGain.connect(this.sfxGain);
      this.engineOsc1.start(); this.engineOsc2.start();

      // Skid / tyre noise loop.
      const skidSrc = ctx.createBufferSource(); skidSrc.buffer = this.noiseBuffer; skidSrc.loop = true;
      const skidFilter = ctx.createBiquadFilter(); skidFilter.type = 'bandpass'; skidFilter.frequency.value = 1900; skidFilter.Q.value = 1.1;
      this.skidGain = ctx.createGain(); this.skidGain.gain.value = 0;
      skidSrc.connect(skidFilter); skidFilter.connect(this.skidGain); this.skidGain.connect(this.sfxGain);
      skidSrc.start();

      this.unlocked = true;
      this.nextNoteTime = ctx.currentTime + 0.08;
      this.musicTimer = window.setInterval(() => this.scheduleMusic(), 35);
      if (ctx.state === 'suspended') void ctx.resume();
      void this.musicTick();
    } catch {
      this.unlocked = false;
    }
  }

  setMusicVolume(v: number): void {
    this.musicVol = v;
    if (this.ctx) this.musicGain.gain.setTargetAtTime(v * 0.55, this.ctx.currentTime, 0.05);
  }

  setSfxVolume(v: number): void {
    this.sfxVol = v;
    if (this.ctx) this.sfxGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05);
  }

  setEngine(active: boolean, speedFrac: number, throttle: number): void {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const v = active ? Math.min(1, Math.max(0, speedFrac)) : 0;
    const freq = 58 + v * 150 + Math.max(0, throttle) * 16;
    this.engineOsc1.frequency.setTargetAtTime(freq, t, 0.05);
    this.engineOsc2.frequency.setTargetAtTime(freq * 0.5, t, 0.05);
    this.engineFilter.frequency.setTargetAtTime(360 + v * 780 + Math.max(0, throttle) * 160, t, 0.06);
    this.engineTarget = active ? 0.042 + v * 0.045 + Math.max(0, throttle) * 0.02 : 0;
    this.engineGain.gain.setTargetAtTime(this.engineTarget, t, 0.08);
  }

  setSkid(amount: number): void {
    if (!this.ctx) return;
    const v = Math.max(0, Math.min(1, amount));
    this.skidGain.gain.setTargetAtTime(v * 0.085, this.ctx.currentTime, 0.05);
  }

  private tone(freq: number, dur: number, type: OscillatorType, gain: number, when = 0, freqEnd?: number, bus?: AudioNode): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + when;
    const osc = ctx.createOscillator(); osc.type = type; osc.frequency.setValueAtTime(freq, t);
    if (freqEnd != null) osc.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + Math.min(0.02, dur * 0.25));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g); g.connect(bus || this.sfxGain);
    osc.start(t); osc.stop(t + dur + 0.03);
  }

  private noise(dur: number, gain: number, filterType: BiquadFilterType, freq: number, when = 0, q = 1, bus?: AudioNode, freqEnd?: number): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + when;
    const src = ctx.createBufferSource(); src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter(); filter.type = filterType; filter.Q.value = q; filter.frequency.setValueAtTime(freq, t);
    if (freqEnd != null) filter.frequency.exponentialRampToValueAtTime(Math.max(30, freqEnd), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter); filter.connect(g); g.connect(bus || this.sfxGain);
    src.start(t); src.stop(t + dur + 0.04);
  }

  // ---------------------------------------------------------------- music
  private musicTick(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    while (this.nextNoteTime < now + 0.14) {
      this.scheduleStep(this.step, this.nextNoteTime);
      // 108 BPM, sixteenth notes.
      this.nextNoteTime += 60 / 108 / 4;
      this.step = (this.step + 1) % 64;
    }
  }

  private async scheduleMusic(): Promise<void> {
    this.musicTick();
  }

  private scheduleStep(step: number, t: number): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const when = t - ctx.currentTime;
    if (when < -0.02) return;
    const bar = Math.floor(step / 16), s = step % 16;
    // A minor – F – C – G, one bar each.
    const chords: number[][] = [[45, 48, 52, 57], [41, 45, 48, 53], [48, 52, 55, 60], [43, 47, 50, 55]]; // A2 C3 E3 A3 etc.
    const midi = (n: number) => 440 * 2 ** ((n - 69) / 12);
    const chord = chords[bar];
    const music = this.musicGain;
    // Pad: layer at the start of each bar.
    if (s === 0) {
      for (const note of chord.slice(0, 3)) {
        const osc = ctx.createOscillator(); osc.type = 'sawtooth'; osc.frequency.value = midi(note + 12) * 1.002;
        const osc2 = ctx.createOscillator(); osc2.type = 'triangle'; osc2.frequency.value = midi(note + 12) * 0.997;
        const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 780; f.Q.value = 0.8;
        const g = ctx.createGain();
        const barDur = (60 / 108) * 4;
        g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.045, t + 0.35);
        g.gain.setValueAtTime(0.045, t + barDur - 0.5); g.gain.linearRampToValueAtTime(0.0001, t + barDur + 0.05);
        osc.connect(f); osc2.connect(f); f.connect(g); g.connect(music);
        osc.start(t); osc2.start(t); osc.stop(t + barDur + 0.1); osc2.stop(t + barDur + 0.1);
      }
    }
    // Bass sequence.
    const bassPattern = [1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0];
    if (bassPattern[s]) {
      const n = chord[0] - 12 + (s === 14 ? 12 : 0);
      this.tone(midi(n), 0.22, 'sawtooth', 0.11, when, undefined, music);
      this.tone(midi(n) * 0.5, 0.22, 'square', 0.08, when, undefined, music);
    }
    // Arpeggio + lead.
    const arpPattern = [0, -1, 1, -1, 2, -1, 3, 1, 2, -1, 1, 3, -1, 2, 1, -1];
    const idx = arpPattern[s];
    if (idx >= 0) {
      const n = chord[idx] + 24;
      this.tone(midi(n), 0.2, 'triangle', 0.065, when, undefined, music);
      this.tone(midi(n) * 2, 0.1, 'sawtooth', 0.018, when, undefined, music);
    }
    // Drums.
    const beat = 60 / 108;
    if (s === 0 || s === 6 || s === 8 || s === 11) {
      this.tone(120, 0.22, 'sine', 0.36, when, 42, music);
    }
    if (s === 4 || s === 12) {
      this.noise(0.16, 0.22, 'bandpass', 1800, when, 0.9, music);
      this.tone(190, 0.09, 'triangle', 0.12, when, 120, music);
    }
    if (s % 2 === 0) this.noise(0.035, s % 4 === 0 ? 0.07 : 0.045, 'highpass', 7400, when, 0.7, music);
    if (s === 14) this.noise(0.16, 0.07, 'highpass', 6500, when, 0.7, music);
    void beat;
  }

  // ---------------------------------------------------------------- sfx
  sfx(name: string): void {
    if (!this.ctx) return;
    switch (name) {
      case 'click': this.tone(620, 0.045, 'triangle', 0.1, 0, 480); break;
      case 'select': this.tone(520, 0.07, 'triangle', 0.12, 0, 780); this.tone(780, 0.09, 'sine', 0.09, 0.06); break;
      case 'hop': this.tone(240, 0.13, 'sine', 0.22, 0, 560); this.noise(0.08, 0.06, 'highpass', 1500); break;
      case 'land': this.tone(90, 0.1, 'sine', 0.25, 0, 48); this.noise(0.08, 0.08, 'lowpass', 420); break;
      case 'pothole':
        this.tone(105, 0.24, 'sine', 0.46, 0, 38);
        this.noise(0.16, 0.26, 'lowpass', 520);
        this.tone(260, 0.08, 'square', 0.12, 0.01, 130);
        break;
      case 'bump':
        this.tone(120, 0.16, 'sine', 0.28, 0, 50); this.noise(0.1, 0.16, 'lowpass', 480);
        break;
      case 'boost':
        this.noise(0.65, 0.28, 'bandpass', 500, 0, 0.7, undefined, 3800);
        this.tone(180, 0.55, 'sawtooth', 0.16, 0, 760);
        this.tone(360, 0.5, 'square', 0.08, 0.05, 1400);
        break;
      case 'driftTier':
        this.tone(880, 0.11, 'triangle', 0.16, 0, 1320);
        this.tone(1320, 0.12, 'sine', 0.12, 0.07, 1760);
        break;
      case 'checkpoint':
        this.tone(880, 0.13, 'sine', 0.2); this.tone(1318.5, 0.22, 'sine', 0.2, 0.09); this.tone(1760, 0.16, 'triangle', 0.08, 0.09);
        break;
      case 'lap':
        this.tone(783.99, 0.13, 'triangle', 0.22); this.tone(1046.5, 0.13, 'triangle', 0.22, 0.11); this.tone(1318.5, 0.28, 'triangle', 0.24, 0.22);
        break;
      case 'finish':
        [0, 4, 7, 12, 16].forEach((semi, i) => this.tone(523.25 * 2 ** (semi / 12), 0.5, 'triangle', 0.2, i * 0.12));
        [523.25, 659.25, 783.99, 1046.5].forEach((f) => this.tone(f, 1.0, 'sawtooth', 0.045, 0.58));
        break;
      case 'count': this.tone(440, 0.16, 'sine', 0.3); this.tone(220, 0.16, 'triangle', 0.12); break;
      case 'go': this.tone(880, 0.48, 'sine', 0.32); this.tone(1320, 0.4, 'triangle', 0.14); break;
      default: break;
    }
  }
}

export const audio = new GameAudio();
