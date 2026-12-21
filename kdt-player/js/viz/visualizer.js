// visualizer.js — canvas visualization: piano-roll overview, 24 voice meters,
// spectrum.
//
// Data sources are AUTHORITATIVE (no approximations):
//  - piano roll: the engine's note events, each carrying its absolute .time
//    (seconds, tick-quantized) — identical in HW and modern modes and correct
//    under any seek/render order
//  - voice meters: 30 Hz snapshots of the REAL engine voice registers
//    (ADSR envelope, pitch, note, channel) captured during the render
//  - spectrum: AnalyserNode on the player output

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const CH_COLORS = [
  '#f7bd48', '#b3cea6', '#dac4a0', '#f7dfbb', '#ffb4ab', '#e3d8cc', '#9a8f80', '#ceebc1',
  '#f7bd48', '#dac4a0', '#e3d8cc', '#b3cea6', '#dac4a0', '#f7dfbb', '#b3cea6', '#e3d8cc',
];
const BG = '#17130b';           // surface-dim (Snae warm dark)
const GRID = '#30240c';
const TEXT = '#9a8f80';
const PLAYHEAD = '#f7bd48';

export class Visualizer {
  constructor(canvasRoll, canvasVoices, canvasSpectrum) {
    this.roll = canvasRoll;
    this.voices = canvasVoices;
    this.spectrum = canvasSpectrum;
    this.duration = 0;
    this.spans = [];            // {start, end, chan, note, vel}
    this.snapshots = null;
    this._rollBitmap = null;    // offscreen static layer
    this._analyser = null;
    this._specData = null;
    this._setup(canvasRoll);
    this._setup(canvasVoices);
    this._setup(canvasSpectrum);
  }

  _setup(c) {
    const dpr = window.devicePixelRatio || 1;
    const r = c.getBoundingClientRect();
    c.width = Math.max(64, Math.floor(r.width * dpr));
    c.height = Math.max(32, Math.floor(r.height * dpr));
    const ctx = c.getContext('2d');
    ctx.scale(dpr, dpr);
    c._w = r.width; c._h = r.height;
  }

  resize() {
    [this.roll, this.voices, this.spectrum].forEach(c => {
      c.getContext('2d').setTransform(1, 0, 0, 1, 0, 0);
      this._setup(c);
    });
    this._rollBitmap = null;   // redraw at the new size
  }

  /** Set the current song's authoritative data (from the full-track render). */
  setSong({ events = [], duration = 0, snapshots = null }) {
    this.duration = Math.max(duration, 0.001);
    this.snapshots = snapshots;
    // pair note-on/off per (chan, note), FIFO (the driver releases ALL voices
    // matching chan+note on key-off, so a queue pairs repeated notes best)
    const open = new Map();     // key -> array of open notes
    const spans = [];
    for (const e of events) {
      if (typeof e.time !== 'number') continue;      // defensive: old-format events
      if (e.t === 'on') {
        const key = (e.chan & 0xF) * 128 + (e.note & 0x7F);
        if (!open.has(key)) open.set(key, []);
        open.get(key).push({ start: e.time, chan: e.chan & 0xF, note: e.note & 0x7F, vel: (e.volL || 0) + (e.volR || 0) });
      } else if (e.t === 'off') {
        const key = (e.chan & 0xF) * 128 + (e.note & 0x7F);
        const q = open.get(key);
        if (q && q.length) {
          const n = q.shift();
          spans.push({ start: n.start, end: e.time, chan: n.chan, note: n.note, vel: n.vel });
        }
      }
    }
    for (const q of open.values())
      for (const n of q) spans.push({ start: n.start, end: this.duration, chan: n.chan, note: n.note, vel: n.vel });
    spans.sort((a, b) => a.start - b.start);
    this.spans = spans;
    this._rollBitmap = null;
  }

  attachAnalyser(analyser) {
    this._analyser = analyser;
    this._specData = new Uint8Array(analyser.frequencyBinCount);
  }

  render(nowSec) {
    this._drawRoll(nowSec);
    this._drawVoices(nowSec);
    this._drawSpectrum();
  }

  // ---- piano roll: whole-song overview + playhead ----
  _drawRoll(nowSec) {
    const c = this.roll, ctx = c.getContext('2d');
    const W = c._w, H = c._h;
    if (!this._rollBitmap) this._buildRollBitmap();

    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    if (this._rollBitmap) {
      ctx.drawImage(this._rollBitmap, 0, 0, W, H);
    } else {
      ctx.fillStyle = TEXT;
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('no notes (play a track to populate)', 8, H / 2);
    }

    // playhead
    if (this.duration > 0 && nowSec !== undefined) {
      const x = Math.max(0, Math.min(1, nowSec / this.duration)) * W;
      ctx.strokeStyle = PLAYHEAD;
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
      ctx.fillStyle = PLAYHEAD;
      ctx.beginPath();
      ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 7);
      ctx.closePath(); ctx.fill();
    }
  }

  _buildRollBitmap() {
    if (!this.spans.length) return;   // keep the empty-state hint (bitmap stays null)
    const c = this.roll;
    const dpr = window.devicePixelRatio || 1;
    const W = c._w, H = c._h;
    if (W <= 0 || H <= 0) return;
    const off = document.createElement('canvas');
    off.width = Math.max(64, Math.floor(W * dpr));
    off.height = Math.max(32, Math.floor(H * dpr));
    const octx = off.getContext('2d');
    octx.scale(dpr, dpr);
    this._rollBitmap = off;
    // note range from data
    let lo = 127, hi = 0;
    for (const s of this.spans) { if (s.note < lo) lo = s.note; if (s.note > hi) hi = s.note; }
    lo = Math.max(0, lo - 2); hi = Math.min(127, hi + 2);
    if (lo >= hi) { lo = 36; hi = 84; }
    const rows = hi - lo + 1;
    const rowH = H / rows;

    // octave grid
    octx.strokeStyle = GRID;
    octx.lineWidth = 1;
    for (let n = lo; n <= hi; n++) {
      if (n % 12 === 0) {
        const y = H - (n - lo + 1) * rowH;
        octx.beginPath(); octx.moveTo(0, y + rowH); octx.lineTo(W, y + rowH); octx.stroke();
      }
    }

    // time grid + labels: pick a step giving ~4-8 marks
    const dur = this.duration;
    let step = 5;
    for (const s of [5, 10, 15, 30, 60, 120, 300, 600]) { step = s; if (dur / s <= 8) break; }
    octx.fillStyle = TEXT;
    octx.font = '10px system-ui, sans-serif';
    octx.textAlign = 'center';
    for (let t = step; t < dur; t += step) {
      const x = (t / dur) * W;
      octx.strokeStyle = GRID;
      octx.globalAlpha = 0.6;
      octx.beginPath(); octx.moveTo(x, 0); octx.lineTo(x, H); octx.stroke();
      octx.globalAlpha = 1;
      octx.fillText(this._fmtTime(t), x, H - 3);
    }
    octx.textAlign = 'left';

    // notes
    for (const s of this.spans) {
      const x0 = (s.start / dur) * W;
      const x1 = (s.end / dur) * W;
      if (x1 - x0 < 0.8 && x1 < 0) continue;
      const y = H - (s.note - lo + 1) * rowH;
      octx.fillStyle = CH_COLORS[s.chan % 16];
      octx.globalAlpha = 0.55 + 0.45 * Math.min(1, (s.vel || 1) / 0x1FFF);
      octx.fillRect(x0, y + 1, Math.max(1.5, x1 - x0), Math.max(2, rowH - 2));
    }
    octx.globalAlpha = 1;

    // note names on C rows
    octx.fillStyle = TEXT;
    octx.font = '9px system-ui, sans-serif';
    for (let n = lo; n <= hi; n++) {
      if (n % 12 === 0) {
        const y = H - (n - lo + 1) * rowH;
        octx.fillText(`${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`, 2, y + rowH - 2);
      }
    }
  }

  _fmtTime(s) {
    s = Math.max(0, s);
    const m = Math.floor(s / 60);
    const ss = Math.floor(s % 60);
    return `${m}:${ss.toString().padStart(2, '0')}`;
  }

  // ---- voice meters: exact engine snapshots ----
  _drawVoices(nowSec) {
    const c = this.voices, ctx = c.getContext('2d');
    const W = c._w, H = c._h;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    const TOP = 16;
    const BOTTOM = 22;
    const n = 24;
    const colW = W / n;

    let snap = null;
    if (this.snapshots && this.snapshots.length && nowSec !== undefined) {
      // binary search nearest snapshot at/before nowSec
      let a = 0, b = this.snapshots.length - 1;
      while (a < b) {
        const m = (a + b + 1) >> 1;
        if (this.snapshots[m].t <= nowSec + 1e-9) a = m; else b = m - 1;
      }
      snap = this.snapshots[a];
    }
    for (let i = 0; i < n; i++) {
      let on = false, env = 0, note = 0, chan = 0;
      if (snap) {
        const w0 = snap.data[i * 2], w1 = snap.data[i * 2 + 1];
        on = (w0 & 0x8000) !== 0;
        env = w0 & 0x7FFF;
        note = w1 & 0x7F;
        chan = (w1 >> 8) & 0xF;
      }
      const x = i * colW;
      const h = Math.min(1, env / 0x7FFF);
      const bh = (H - TOP - BOTTOM) * h;
      ctx.fillStyle = on ? CH_COLORS[chan % 16] : '#30240c';
      ctx.fillRect(x + 2, H - BOTTOM - bh, colW - 4, Math.max(on ? 2 : 0, bh));
      if (on && note && colW >= 20) {
        ctx.fillStyle = '#d1c5b4';
        ctx.textAlign = 'center';
        ctx.font = '8px system-ui, sans-serif';
        ctx.fillText(NOTE_NAMES[note % 12] + (Math.floor(note / 12) - 1), x + colW / 2, H - 8);
        ctx.fillText('ch' + chan, x + colW / 2, H - 1);
        ctx.textAlign = 'left';
      }
    }
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = TEXT;
    ctx.fillText('voices', 6, 12);
  }

  // ---- spectrum ----
  _drawSpectrum() {
    const c = this.spectrum, ctx = c.getContext('2d');
    const W = c._w, H = c._h;
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    if (!this._analyser) {
      ctx.fillStyle = TEXT;
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('spectrum (play to activate)', 8, H / 2);
      return;
    }
    this._analyser.getByteFrequencyData(this._specData);
    const bins = this._specData.length;
    const bars = 48;
    const bw = W / bars;
    for (let i = 0; i < bars; i++) {
      const f0 = Math.floor(Math.pow(bins, i / bars));
      const f1 = Math.max(f0 + 1, Math.floor(Math.pow(bins, (i + 1) / bars)));
      let m = 0;
      for (let k = f0; k < f1 && k < bins; k++) m = Math.max(m, this._specData[k]);
      const h = (m / 255) * (H - 8);
      const grad = ctx.createLinearGradient(0, H, 0, H - h);
      grad.addColorStop(0, '#5e4200');
      grad.addColorStop(1, '#f7bd48');
      ctx.fillStyle = grad;
      ctx.fillRect(i * bw + 1, H - h, bw - 2, h);
    }
  }
}
