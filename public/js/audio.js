// Procedural Web Audio: F1 engine (with gear shifts), jet engine, guns, missiles, explosions, UI.
export class Sfx {
  constructor() { this.ctx = null; this.muted = false; this.kind = null; }

  unlock() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.5;
      const comp = this.ctx.createDynamicsCompressor();
      this.master.connect(comp); comp.connect(this.ctx.destination);
      const len = this.ctx.sampleRate * 2;
      this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this._buildEngines();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  _buildEngines() {
    const c = this.ctx;
    // F1: two detuned saws + square through resonant lowpass, plus intake noise
    this.f1 = { g: c.createGain(), f: c.createBiquadFilter(), o: [] };
    this.f1.g.gain.value = 0; this.f1.f.type = 'lowpass'; this.f1.f.Q.value = 3;
    for (const [type, mul] of [['sawtooth', 1], ['sawtooth', 1.008], ['square', 2]]) {
      const o = c.createOscillator(); o.type = type; o.frequency.value = 100;
      const g = c.createGain(); g.gain.value = type === 'square' ? 0.25 : 0.5;
      o.connect(g); g.connect(this.f1.f); o.start(); this.f1.o.push({ o, mul });
    }
    this.f1.f.connect(this.f1.g); this.f1.g.connect(this.master);
    // Jet: filtered noise roar + low sine rumble
    this.jet = { g: c.createGain(), f: c.createBiquadFilter(), src: c.createBufferSource(), rum: c.createOscillator(), rg: c.createGain(), ab: c.createGain(), abf: c.createBiquadFilter(), abs: c.createBufferSource() };
    this.jet.src.buffer = this.noise; this.jet.src.loop = true;
    this.jet.f.type = 'bandpass'; this.jet.f.frequency.value = 600; this.jet.f.Q.value = 0.7;
    this.jet.g.gain.value = 0;
    this.jet.src.connect(this.jet.f); this.jet.f.connect(this.jet.g); this.jet.g.connect(this.master);
    this.jet.rum.type = 'sawtooth'; this.jet.rum.frequency.value = 55; this.jet.rg.gain.value = 0;
    this.jet.rum.connect(this.jet.rg); this.jet.rg.connect(this.master);
    this.jet.abs.buffer = this.noise; this.jet.abs.loop = true;
    this.jet.abf.type = 'lowpass'; this.jet.abf.frequency.value = 300; this.jet.ab.gain.value = 0;
    this.jet.abs.connect(this.jet.abf); this.jet.abf.connect(this.jet.ab); this.jet.ab.connect(this.master);
    this.jet.src.start(); this.jet.rum.start(); this.jet.abs.start();
    // Tyre squeal / wind
    this.skid = { g: c.createGain(), f: c.createBiquadFilter(), s: c.createBufferSource() };
    this.skid.s.buffer = this.noise; this.skid.s.loop = true; this.skid.f.type = 'bandpass'; this.skid.f.frequency.value = 1800; this.skid.f.Q.value = 6;
    this.skid.g.gain.value = 0; this.skid.s.connect(this.skid.f); this.skid.f.connect(this.skid.g); this.skid.g.connect(this.master); this.skid.s.start();
    this.wind = { g: c.createGain(), f: c.createBiquadFilter(), s: c.createBufferSource() };
    this.wind.s.buffer = this.noise; this.wind.s.loop = true; this.wind.f.type = 'highpass'; this.wind.f.frequency.value = 500;
    this.wind.g.gain.value = 0; this.wind.s.connect(this.wind.f); this.wind.f.connect(this.wind.g); this.wind.g.connect(this.master); this.wind.s.start();
  }

  setMuted(m) { this.muted = m; if (this.master) this.master.gain.setTargetAtTime(m ? 0 : 0.5, this.ctx.currentTime, 0.05); }

  // speed in m/s, throttle 0..1
  updateF1(speed, throttle, slip, on) {
    if (!this.ctx) return; const t = this.ctx.currentTime;
    if (!on) { this.f1.g.gain.setTargetAtTime(0, t, 0.1); this.skid.g.gain.setTargetAtTime(0, t, 0.1); this.wind.g.gain.setTargetAtTime(0, t, 0.1); return; }
    const gears = [0, 22, 40, 56, 70, 83, 97]; // upper speed per gear
    let g = 1; while (g < 7 && speed > gears[g]) g++;
    g = Math.min(g, 7);
    const lo = gears[g - 1], hi = gears[g] || 100;
    const rpm = 0.28 + 0.72 * Math.min(1, Math.max(0, (speed - lo * 0.8) / (hi - lo * 0.8)));
    const f = 70 + rpm * 330;
    for (const { o, mul } of this.f1.o) o.frequency.setTargetAtTime(f * mul, t, 0.03);
    this.f1.f.frequency.setTargetAtTime(500 + rpm * 2600 + throttle * 1200, t, 0.05);
    this.f1.g.gain.setTargetAtTime(0.09 + throttle * 0.09, t, 0.05);
    this.skid.g.gain.setTargetAtTime(Math.min(0.12, Math.max(0, slip - 3) * 0.02), t, 0.05);
    this.wind.g.gain.setTargetAtTime(Math.min(0.14, speed / 700), t, 0.1);
    return g;
  }

  updateJet(speed, throttle, on) {
    if (!this.ctx) return; const t = this.ctx.currentTime;
    if (!on) { for (const n of [this.jet.g, this.jet.rg, this.jet.ab, this.wind.g]) n.gain.setTargetAtTime(0, t, 0.1); return; }
    this.jet.f.frequency.setTargetAtTime(350 + throttle * 1700, t, 0.1);
    this.jet.g.gain.setTargetAtTime(0.12 + throttle * 0.2, t, 0.1);
    this.jet.rum.frequency.setTargetAtTime(45 + throttle * 50, t, 0.1);
    this.jet.rg.gain.setTargetAtTime(0.06 + throttle * 0.1, t, 0.1);
    this.jet.ab.gain.setTargetAtTime(throttle > 0.9 ? 0.3 : 0, t, 0.15);
    this.wind.g.gain.setTargetAtTime(Math.min(0.2, speed / 1500), t, 0.1);
  }

  _tone(f0, f1, dur, type = 'sine', vol = 0.2, delay = 0) {
    if (!this.ctx || this.muted) return; const t = this.ctx.currentTime + delay;
    const o = this.ctx.createOscillator(), g = this.ctx.createGain(); o.type = type;
    o.frequency.setValueAtTime(f0, t); if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master); o.start(t); o.stop(t + dur + 0.05);
  }
  _noise(dur, f0, f1, vol, type = 'bandpass', delay = 0) {
    if (!this.ctx || this.muted) return; const t = this.ctx.currentTime + delay;
    const s = this.ctx.createBufferSource(); s.buffer = this.noise;
    const f = this.ctx.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(Math.max(30, f1), t + dur);
    const g = this.ctx.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f); f.connect(g); g.connect(this.master); s.start(t, Math.random()); s.stop(t + dur + 0.05);
  }
  click() { this.unlock(); this._tone(600, 800, 0.06, 'triangle', 0.12); }
  beep(go) { this.unlock(); this._tone(go ? 880 : 440, go ? 880 : 440, go ? 0.5 : 0.2, 'square', 0.12); }
  gun() { this._noise(0.07, 3000, 800, 0.35, 'highpass'); this._tone(180, 70, 0.06, 'square', 0.12); }
  missile() { this._noise(0.9, 2500, 300, 0.4); this._tone(120, 400, 0.5, 'sawtooth', 0.1); }
  lock() { this._tone(1400, 1400, 0.07, 'square', 0.1); }
  explosion(big = 1) { this._noise(1.2 * big, 900, 40, 0.8, 'lowpass'); this._tone(90, 30, 0.7 * big, 'sine', 0.5); }
  hit() { this._tone(900, 300, 0.1, 'square', 0.15); this._noise(0.1, 4000, 1000, 0.25); }
  bump(i = 1) { this._noise(0.25, 600, 120, 0.4 * i, 'lowpass'); this._tone(110, 40, 0.2, 'triangle', 0.3 * i); }
  gate() { this._tone(880, 880, 0.1, 'sine', 0.2); this._tone(1320, 1320, 0.18, 'sine', 0.2, 0.08); }
  lap() { this._tone(660, 660, 0.12, 'triangle', 0.2); this._tone(990, 990, 0.25, 'triangle', 0.2, 0.1); }
  boost() { this._noise(0.4, 400, 2500, 0.3); }
  warn() { this._tone(1000, 1000, 0.08, 'square', 0.1); }
  win(won) { [523, 659, 784, 1046].forEach((f, i) => this._tone(won ? f : f * 0.7, won ? f : f * 0.7, 0.3, 'triangle', 0.2, i * 0.13)); }
  stopAll() { this.updateF1(0, 0, 0, false); this.updateJet(0, 0, false); }
}
