// visualizer.js — canvas visualization: piano-roll, 24 voice meters, spectrum.

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const CH_COLORS = [
  '#c9a86a', '#7ea8c9', '#a87ec9', '#7ec9a8', '#c97e7e', '#c9b97e', '#7e9ec9', '#a8c97e',
  '#c97eb4', '#7ec9c9', '#c9c97e', '#9e7ec9', '#7ea89e', '#c98f7e', '#8fa8c9', '#c97e9e',
];

export class Visualizer {
  constructor(canvasRoll, canvasVoices, canvasSpectrum) {
    this.roll = canvasRoll;
    this.voices = canvasVoices;
    this.spectrum = canvasSpectrum;
    this.noteEvents = [];   // {time, chan, note, vel, dur}
    this.activeNotes = [];  // {chan, note, on}
    this.nowSec = 0;
    this.windowSec = 14;
    this.voiceState = [];
    this.channelState = [];
    this._palette = CH_COLORS;

    // spectrum analyser hookup done by the app
    this._specData = null;
    this._setupDPR(canvasRoll);
    this._setupDPR(canvasVoices);
    this._setupDPR(canvasSpectrum);
  }

  _setupDPR(c) {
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
      const ctx = c.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      this._setupDPR(c);
    });
  }

  /** Feed an event batch from the engine hooks (HW mode). */
  pushEvents(events, atSec, channelOfVoice) {
    for (const e of events) {
      if (e.t === 'on') {
        this.noteEvents.push({ time: atSec, chan: e.chan, note: e.note, vel: e.volL + e.volR, on: true });
        this.activeNotes.push({ chan: e.chan, note: e.note });
      } else if (e.t === 'off') {
        this.noteEvents.push({ time: atSec, chan: e.chan, note: e.note, on: false });
      } else if (e.t === 'cc') {
        // could map info types; not drawn for now
      }
    }
    if (this.noteEvents.length > 4000) this.noteEvents.splice(0, 2000);
  }

  pushNoteOff(chan, note, atSec) {
    this.noteEvents.push({ time: atSec, chan, note, on: false });
  }

  attachAnalyser(analyser) {
    this._analyser = analyser;
    this._specData = new Uint8Array(analyser.frequencyBinCount);
  }

  render(nowSec) {
    this.nowSec = nowSec;
    this._drawRoll();
    this._drawVoices();
    this._drawSpectrum();
  }

  _drawRoll() {
    const c = this.roll, ctx = c.getContext('2d');
    const W = c._w, H = c._h;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, W, H);

    // note range: derive from events, default 24..96
    let lo = 127, hi = 0;
    for (const n of this.noteEvents) { if (n.note < lo) lo = n.note; if (n.note > hi) hi = n.note; }
    if (lo > hi) { lo = 36; hi = 84; }
    lo = Math.max(0, lo - 2); hi = Math.min(127, hi + 2);
    const rows = hi - lo + 1;
    const rowH = H / rows;

    // octave lines
    ctx.strokeStyle = '#1c2430';
    ctx.lineWidth = 1;
    for (let n = lo; n <= hi; n++) {
      if (n % 12 === 0) {
        const y = H - (n - lo + 1) * rowH;
        ctx.beginPath(); ctx.moveTo(0, y + rowH); ctx.lineTo(W, y + rowH); ctx.stroke();
      }
    }

    // notes: current time at 85% width
    const pxPerSec = (W * 0.85) / this.windowSec;
    const t0 = this.nowSec - this.windowSec * 0.85;
    // build spans: on → off pairing per (chan,note)
    const open = new Map();
    const spans = [];
    for (const n of this.noteEvents) {
      if (n.time < t0 - 4) continue;
      const key = n.chan * 128 + n.note;
      if (n.on) open.set(key, n.time);
      else if (open.has(key)) {
        spans.push({ chan: n.chan, note: n.note, start: open.get(key), end: n.time });
        open.delete(key);
      }
    }
    for (const [key, st] of open) spans.push({ chan: Math.floor(key / 128), note: key % 128, start: st, end: this.nowSec + 0.1 });

    for (const s of spans) {
      const x0 = (s.start - t0) * pxPerSec;
      const x1 = (s.end - t0) * pxPerSec;
      if (x1 < 0 || x0 > W) continue;
      const y = H - (s.note - lo + 1) * rowH;
      ctx.fillStyle = this._palette[s.chan % 16];
      ctx.globalAlpha = 0.9;
      ctx.fillRect(x0, y + 1, Math.max(2, x1 - x0), Math.max(2, rowH - 2));
      ctx.globalAlpha = 1;
    }

    // playhead
    const px = W * 0.85;
    ctx.strokeStyle = '#e8c987';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, H); ctx.stroke();

    // labels
    ctx.fillStyle = '#556070';
    ctx.font = '10px monospace';
    for (let n = lo; n <= hi; n++) {
      if (n % 12 === 0) {
        const y = H - (n - lo + 1) * rowH;
        ctx.fillText(`${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`, 2, y + rowH - 2);
      }
    }
  }

  _drawVoices() {
    const c = this.voices, ctx = c.getContext('2d');
    const W = c._w, H = c._h;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, W, H);
    const TOP = 20;            // reserved: label row (never overlapped by bars)
    const BOTTOM = 26;         // reserved: note/channel captions
    const n = this.voiceState.length || 24;
    const colW = W / n;
    for (let i = 0; i < n; i++) {
      const v = this.voiceState[i] || { on: false, env: 0 };
      const x = i * colW;
      const h = Math.min(1, (v.env || 0) / 32767);
      const bh = (H - TOP - BOTTOM) * h;
      ctx.fillStyle = v.on ? this._palette[(v.chan || 0) % 16] : '#232b36';
      ctx.fillRect(x + 2, H - BOTTOM - bh, colW - 4, Math.max(v.on ? 2 : 0, bh));
      // note label (adaptive: note name always, channel only when columns are wide)
      if (v.on && v.note) {
        ctx.fillStyle = '#aeb9c6';
        ctx.textAlign = 'center';
        if (colW >= 30) {
          ctx.font = '8px monospace';
          ctx.fillText(NOTE_NAMES[v.note % 12] + (Math.floor(v.note / 12) - 1), x + colW / 2, H - 12);
          ctx.fillText('ch' + v.chan, x + colW / 2, H - 2);
        } else if (colW >= 18) {
          ctx.font = '7px monospace';
          ctx.fillText(NOTE_NAMES[v.note % 12] + (Math.floor(v.note / 12) - 1), x + colW / 2, H - 8);
        }
        ctx.textAlign = 'left';
      }
    }
    // corner label (reserved top row — no scrim needed)
    ctx.font = '10px monospace';
    ctx.fillStyle = '#556070';
    ctx.fillText('SPU voices', 6, 13);
  }

  _drawSpectrum() {
    const c = this.spectrum, ctx = c.getContext('2d');
    const W = c._w, H = c._h;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, W, H);
    if (!this._analyser) {
      ctx.fillStyle = '#556070';
      ctx.font = '11px monospace';
      ctx.fillText('spectrum (play to activate)', 8, H / 2);
      return;
    }
    this._analyser.getByteFrequencyData(this._specData);
    const bins = this._specData.length;
    const bars = 64;
    const bw = W / bars;
    for (let i = 0; i < bars; i++) {
      // log-ish frequency mapping
      const f0 = Math.floor(Math.pow(bins, i / bars));
      const f1 = Math.max(f0 + 1, Math.floor(Math.pow(bins, (i + 1) / bars)));
      let m = 0;
      for (let k = f0; k < f1 && k < bins; k++) m = Math.max(m, this._specData[k]);
      const h = (m / 255) * (H - 8);
      const grad = ctx.createLinearGradient(0, H, 0, H - h);
      grad.addColorStop(0, '#5a4a2a');
      grad.addColorStop(1, '#e8c987');
      ctx.fillStyle = grad;
      ctx.fillRect(i * bw + 1, H - h, bw - 2, h);
    }
  }
}
