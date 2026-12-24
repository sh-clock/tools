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
//
// The roll supports zoom/pan (wheel / drag / dblclick). It is PURE view state:
// zooming never pauses, seeks or starts playback.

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
    // zoom view state (zoomSec null/0 = whole song)
    this.zoomSec = null;        // visible window length in seconds
    this.zoomCenterSec = null;  // window center (meaningful when zoomed only)
    this._zoomDirty = false;    // window moved -> rebuild the bitmap lazily
    this._lastNow = undefined;  // playhead-follow: time advancing = playing
    this._drag = null;          // active pan drag {id, x}
    this._setup(canvasRoll);
    this._setup(canvasVoices);
    this._setup(canvasSpectrum);
    this._wireRollInput(canvasRoll);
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
    this._zoomDirty = true;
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
    // keep the zoom window across songs, clamped to the new duration
    const prevZoom = this.zoomSec, prevCenter = this.zoomCenterSec;
    if (prevZoom > 0 && this.duration > 2) {
      this.zoomSec = Math.min(prevZoom, this.duration);
      if (this.zoomSec >= this.duration - 1e-9) {
        this.zoomSec = null; this.zoomCenterSec = null;
      } else {
        const half = this.zoomSec / 2;
        this.zoomCenterSec = Math.max(half, Math.min(this.duration - half,
          prevCenter != null ? prevCenter : this.duration / 2));
      }
    } else {
      this.zoomSec = null;
      this.zoomCenterSec = null;
    }
    this._rollBitmap = null;
    this._zoomDirty = true;
    this._updateCursor();
  }

  // ---- roll zoom/pan (view state only — never touches playback) ----
  get zoomed() {
    return !!(this.zoomSec && this.duration > 0 && this.zoomSec < this.duration);
  }

  /** Visible time range, or null when showing the whole song. */
  _zoomWindow() {
    if (!this.zoomed) return null;
    const len = this.zoomSec;
    const start = Math.max(0, Math.min(this.duration - len, this.zoomCenterSec - len / 2));
    return { start, len };
  }

  /** Scale the window by factor (0.5 = in 2x, 2 = out), keeping anchorSec at
   *  the same on-screen x. Clamped to [2s, duration]; reaching the whole song
   *  resets to the overview. */
  zoom(factor, anchorSec) {
    if (!(factor > 0) || this.duration < 2) return;   // nothing zoomable
    const win = this._zoomWindow();
    const len = win ? win.len : this.duration;
    const start = win ? win.start : 0;
    if (!isFinite(anchorSec)) anchorSec = win ? this.zoomCenterSec : this.duration / 2;
    const rel = Math.max(0, Math.min(1, (anchorSec - start) / len));   // anchor's x
    const nw = Math.min(Math.max(len * factor, 2), this.duration);
    if (nw >= this.duration - 1e-9) { this.zoomReset(); return; }
    const half = nw / 2;
    this.zoomSec = nw;
    this.zoomCenterSec = Math.max(half, Math.min(this.duration - half, anchorSec + (0.5 - rel) * nw));
    this._zoomDirty = true;
    this._updateCursor();
  }

  zoomReset() {
    this.zoomSec = null;
    this.zoomCenterSec = null;
    this._rollBitmap = null;   // back to the whole-song bitmap
    this._zoomDirty = false;
    this._updateCursor();
  }

  /** Pan the window by deltaSec, clamped to the song. No-op when zoomed out. */
  zoomPan(deltaSec) {
    if (!this.zoomed || !isFinite(deltaSec)) return;
    const half = this.zoomSec / 2;
    this.zoomCenterSec = Math.max(half, Math.min(this.duration - half, this.zoomCenterSec + deltaSec));
    this._zoomDirty = true;
  }

  _updateCursor() {
    this.roll.style.cursor = this.zoomed ? (this._drag ? 'grabbing' : 'grab') : '';
  }

  /** Wheel zoom + drag pan + dblclick reset on the roll canvas. */
  _wireRollInput(c) {
    // wheel: zoom at the time under the mouse; ctrl (trackpad pinch) is finer
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.duration < 2) return;
      const fine = e.ctrlKey ? 1.05 : 1.15;
      const r = c.getBoundingClientRect();
      const win = this._zoomWindow();
      const start = win ? win.start : 0, len = win ? win.len : this.duration;
      const rel = r.width > 0 ? Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) : 0.5;
      this.zoom(e.deltaY > 0 ? fine : 1 / fine, start + rel * len);
    }, { passive: false });

    // drag to pan (zoomed only); the page never scrolls from the roll
    c.style.touchAction = 'none';
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.zoomed) return;
      this._drag = { id: e.pointerId, x: e.clientX };
      try { c.setPointerCapture(e.pointerId); } catch (_) { /* unbacked pointer */ }
      this._updateCursor();
    });
    c.addEventListener('pointermove', (e) => {
      if (!this._drag || e.pointerId !== this._drag.id) return;
      const dx = e.clientX - this._drag.x;
      this._drag.x = e.clientX;
      const W = c._w || c.getBoundingClientRect().width;
      if (W > 0) this.zoomPan(-(dx / W) * this.zoomSec);
    });
    const endDrag = (e) => {
      if (!this._drag || (e.pointerId !== undefined && e.pointerId !== this._drag.id)) return;
      this._drag = null;
      this._updateCursor();
    };
    c.addEventListener('pointerup', endDrag);
    c.addEventListener('pointercancel', endDrag);
    c.addEventListener('lostpointercapture', endDrag);

    c.addEventListener('dblclick', () => this.zoomReset());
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

  // ---- piano roll: whole-song overview / zoom window + playhead ----
  _drawRoll(nowSec) {
    const c = this.roll, ctx = c.getContext('2d');
    const W = c._w, H = c._h;

    // zoomed: the window follows the playhead while playing (playing = time
    // advancing frame over frame — no timers, decided once per frame here)
    if (this.zoomed && nowSec !== undefined) {
      const advancing = this._lastNow !== undefined && nowSec > this._lastNow + 1e-4;
      const win = this._zoomWindow();
      if (advancing && win) {
        const rel = (nowSec - win.start) / win.len;
        if (rel < 0.1 || rel > 0.9) {   // left the middle 80% -> re-center
          const half = win.len / 2;
          this.zoomCenterSec = Math.max(half, Math.min(this.duration - half, nowSec));
          this._zoomDirty = true;
        }
      }
    }
    this._lastNow = nowSec;

    // (re)build the bitmap lazily — at most once per frame however often the
    // window moved (wheel/pan can fire much faster than the RAF loop)
    if (this._zoomDirty || !this._rollBitmap) {
      this._buildRollBitmap();
      this._zoomDirty = false;
    }
    const win = this._zoomWindow();

    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);
    if (this._rollBitmap) {
      ctx.drawImage(this._rollBitmap, 0, 0, W, H);
    } else {
      ctx.fillStyle = TEXT;
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('no notes (play a track to populate)', 8, H / 2);
    }

    // playhead (x math against the window when zoomed)
    if (this.duration > 0 && nowSec !== undefined) {
      let rel;
      if (win) {
        rel = (nowSec - win.start) / win.len;
        if (rel < 0 || rel > 1) rel = null;   // outside the window: hidden
      } else {
        rel = Math.max(0, Math.min(1, nowSec / this.duration));
      }
      if (rel !== null) {
        const x = rel * W;
        ctx.strokeStyle = PLAYHEAD;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
        ctx.fillStyle = PLAYHEAD;
        ctx.beginPath();
        ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 7);
        ctx.closePath(); ctx.fill();
      }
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

    // visible time range: the zoom window, or the whole song
    const win = this._zoomWindow();
    const t0 = win ? win.start : 0;
    const dur = win ? win.len : this.duration;   // window length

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

    // time grid + labels: finer steps for narrow zoom windows, else ~4-8 marks
    let step;
    if (win && dur < 10) step = 1;
    else if (win && dur < 30) step = 5;
    else if (win && dur < 120) step = 15;
    else {
      step = 5;
      for (const s of [5, 10, 15, 30, 60, 120, 300, 600]) { step = s; if (dur / s <= 8) break; }
    }
    octx.fillStyle = TEXT;
    octx.font = '10px system-ui, sans-serif';
    octx.textAlign = 'center';
    for (let t = t0 > 0 ? Math.ceil(t0 / step) * step : step; t < t0 + dur; t += step) {
      const x = ((t - t0) / dur) * W;
      octx.strokeStyle = GRID;
      octx.globalAlpha = 0.6;
      octx.beginPath(); octx.moveTo(x, 0); octx.lineTo(x, H); octx.stroke();
      octx.globalAlpha = 1;
      octx.fillText(this._fmtTime(t), x, H - 3);
    }
    octx.textAlign = 'left';

    // notes (clipped to the visible range)
    for (const s of this.spans) {
      const x0 = ((s.start - t0) / dur) * W;
      const x1 = ((s.end - t0) / dur) * W;
      if (x1 <= 0 || x0 >= W) continue;   // fully outside the window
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
