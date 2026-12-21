// midiExport.js — KDT (Silent Hill PS1 BGM sequencer format) → Standard MIDI
// File export. Task 2-a of the KDT player project.
//
// Event semantics are a faithful re-implementation of the Konami "libsd"
// sequencer driver as ported in ../core/libsd.js (verbatim port of
// silent-hill-decomp/src/bodyprog/libsd/*.c, GPL-3.0). The relevant driver
// functions (C names + decomp addresses, stable references):
//   - readtrack2()      smf_mid.c 0x800A81F4 — KDT event decoding
//   - readvarinum()     smf_mid.c 0x800A72B4 — KDT delta varints
//   - midi_file_out()   smf_mid.c 0x800A85xx — case 2 (KDT): track locations,
//                        first delta, initial status_value_25 = 0, tempo 104
//   - midi_smf_main()   smf_mid.c 0x800A8950 — the do-while loop that defines
//                        WHEN events fire (this is where the chaining rule
//                        comes from: readtrack2 returning 1 => the next event
//                        is decoded with NO intervening delta)
//   - delta_time_conv() smf_mid.c — tickdiv → internal tick conversion
//   - metaevent()       smf_mid.c — 0x51 tempo: us/quarter → BPM → tempo_inc
//                        (trunc(100*BPM/115)) — the inverse of that mapping is
//                        the 'intended' tempo mode below
//
// Pure ES module, no dependencies, Node ≥ 18 and browsers.
// See ./midiExport.README.md for the full mapping documentation.

// Sequencer interrupt rate: RCNT2 target 7328 at sysclk/8 (4.2336 MHz) → one
// interrupt every 7328/4233600 s (verified in WORKLOG; the byte-identical core
// comparison against the C harness used exactly this rate).
const SEQ_HZ = 577.8704;

// Default tempo increment. midi_file_out() case 2 sets mf_tempo2_16 = 104 for
// every KDT track before playback; 104 is also used when a file contains no
// 0x47 tempo event at all.
const DEFAULT_TEMPO_INC = 104;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------
const hex2 = (b) => '0x' + b.toString(16).toUpperCase().padStart(2, '0');

function fail(msg) { throw new Error(`midiExport: ${msg}`); }

/** Growing byte buffer (no O(n²) string building). */
class ByteWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.len = 0; }
  grow(n) {
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  ensure(n) { if (this.len + n > this.buf.length) this.grow(n); }
  u8(v) { this.ensure(1); this.buf[this.len++] = v & 0xff; }
  u16be(v) { this.ensure(2); this.buf[this.len++] = (v >> 8) & 0xff; this.buf[this.len++] = v & 0xff; }
  u32be(v) { this.ensure(4); this.buf[this.len++] = (v >>> 24) & 0xff; this.buf[this.len++] = (v >>> 16) & 0xff; this.buf[this.len++] = (v >>> 8) & 0xff; this.buf[this.len++] = v & 0xff; }
  patchU32be(at, v) { this.buf[at] = (v >>> 24) & 0xff; this.buf[at + 1] = (v >>> 16) & 0xff; this.buf[at + 2] = (v >>> 8) & 0xff; this.buf[at + 3] = v & 0xff; }
  bytes(arr) { this.ensure(arr.length); this.buf.set(arr, this.len); this.len += arr.length; }
  ascii(s) { this.ensure(s.length); for (let i = 0; i < s.length; i++) this.buf[this.len++] = s.charCodeAt(i); }
  /** Standard SMF varint (MSB first, bit7 = continuation). Value ≤ 0x0FFFFFFF. */
  varint(v) {
    if (v > 0x0fffffff) fail(`delta ${v} does not fit an SMF varint (max 0x0FFFFFFF); use a smaller ppq or the native tickdiv`);
    if (v < 0x80) { this.u8(v); return; }          // fast path (most deltas)
    const groups = [];
    let x = v >>> 0;
    while (x > 0) { groups.push(x & 0x7f); x >>>= 7; }
    this.ensure(groups.length);
    for (let i = groups.length - 1; i >= 0; i--) this.buf[this.len++] = i === 0 ? groups[i] : (groups[i] | 0x80);
  }
  done() { return this.buf.subarray(0, this.len); }
}

// ---------------------------------------------------------------------------
// KDT header parsing (Seqhdr, readheader KDT_MODE, midi_file_out case 2)
// ---------------------------------------------------------------------------
/**
 * KDT1:  'KDT1' | u32 size | u32 tickdiv | u32 trackCount | u16 sizes[trackCount]
 *        → track n data at 0x10 + 2*trackCount + Σ sizes[0..n)
 * 'KDT': same, but the size table always has 32 entries at 0x10 and track data
 *        starts at 0x50 (midi_file_out: `loc = form[3]=='1' ? tracks*2+0x10 : 0x50`).
 * Driver clamps trackCount to 32 (readheader: `if (tracks > 32) tracks = 32`)
 * and then computes locations from the CLAMPED count — mirrored here.
 */
function parseKdtHeader(u8) {
  if (u8.length < 16) fail(`not a KDT file (only ${u8.length} bytes — cannot read the 16-byte header)`);
  const form = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  if (form !== 'KDT1' && form !== 'KDT ') {
    fail(`not a KDT file (form bytes ${hex2(u8[0])} ${hex2(u8[1])} ${hex2(u8[2])} ${hex2(u8[3])}; expected 'KDT1' or 'KDT ')`);
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const sizeField = dv.getUint32(4, true) >>> 0;    // driver: mf_data_size (egetc bound)
  const tickdiv = dv.getUint32(8, true) >>> 0;
  const trackCountRaw = dv.getUint32(12, true) >>> 0;

  if (sizeField > u8.length) fail(`header size field ${sizeField} exceeds file length ${u8.length} (truncated file?)`);
  if (tickdiv === 0) fail('tickdiv is 0 (SMF division must be ≥ 1)');
  if (trackCountRaw === 0) fail('track count is 0');

  const trackCount = Math.min(trackCountRaw, 32);  // driver clamp (readheader)
  const isKdt1 = form === 'KDT1';
  const dataStart = isKdt1 ? 0x10 + trackCount * 2 : 0x50;
  if (u8.length < dataStart) fail(`file too short for the ${form === 'KDT1' ? 'KDT1' : '"KDT " 0x50'} layout (need ≥ ${dataStart}, got ${u8.length})`);

  const sizes = new Array(trackCount);
  const offsets = new Array(trackCount);
  let off = dataStart;
  for (let i = 0; i < trackCount; i++) {
    const sz = dv.getUint16(0x10 + i * 2, true) & 0xffff;
    if (off + sz > u8.length) fail(`track ${i} (size ${sz}) at offset ${off} runs past the end of the file (length ${u8.length})`);
    sizes[i] = sz;
    offsets[i] = off;
    off += sz;
  }
  if (sizeField < off) {
    fail(`header size field ${sizeField} is smaller than the track data (${off} bytes) — inconsistent header`);
  }
  return { form, tickdiv, trackCount, trackCountRaw, dataStart, sizes, offsets, sizeField };
}

// ---------------------------------------------------------------------------
// KDT track walker — mirrors readtrack2() + midi_smf_main()'s do-while
// ---------------------------------------------------------------------------
/**
 * Walks one KDT track and returns its events with ABSOLUTE times in KDT
 * ticks (tickdiv units), in firing order.
 *
 * The driver's timing model (midi_smf_main): events are decoded in batches.
 * After an event that "returns 1" from readtrack2 the next event is decoded
 * immediately — same tick, NO delta varint is read. After an event that
 * "returns 0" a delta varint is read and the next batch fires that many ticks
 * later (delta 0 = same tick). readtrack2's return value is
 * `(dataByte & 0x80) > 0` for every event kind except:
 *   0x4A → returns 0 (explicit), 0x4B → returns 1 (explicit).
 * The first event of a track is preceded by a delta varint (midi_file_out:
 * `p.mf_delta_time_1C = readvarinum(p)` before playback starts).
 */
function walkTrack(u8, start, size, trackIdx, wantMarkers) {
  let pos = start;
  const end = start + size;
  const rd = (what) => {
    if (pos >= end) {
      fail(`track ${trackIdx}: ${what} runs past track end (offset ${pos}, track ends ${end}) — truncated or corrupt track (missing 0x7F marker?)`);
    }
    return u8[pos++];
  };
  // readvarinum (smf_mid.c 0x800A72B4): first byte 0 → delta 0; bit7 of any
  // byte = continuation. Accumulates in 32-bit arithmetic like the driver.
  const readVarint = () => {
    let c = rd('delta varint');
    if (c === 0) return 0;
    let v = c;
    if (c & 0x80) {
      v = c & 0x7f;
      do { c = rd('delta varint'); v = ((v << 7) + (c & 0x7f)) | 0; } while (c & 0x80);
    }
    return v >>> 0;
  };

  const events = [];
  let time = readVarint();   // first delta (KDT ticks)
  let ch = 0;                // p.midi_ch_27: constructor default 0, only 0x46 changes it
  let statusNote = 0;        // p.status_value_25: midi_file_out sets 0 before playback

  for (;;) {
    const c = rd('event byte');
    if (c < 0x80) {
      // ---- note event (readtrack2: `!(c & 0x80)`) ----
      const v = rd('velocity byte');
      if (v & 0x7f) {
        // key_on(ch, c, v&0x7f) — driver readtrack2 line ~1017
        events.push({ t: time, type: 'on', ch, note: c, vel: v & 0x7f });
      } else {
        // velocity 0 → key_off(ch, c, 0): note-off of THIS event's note
        events.push({ t: time, type: 'off', ch, note: c });
      }
      statusNote = c;        // p.status_value_25 = c (the note byte)
      if (!(v & 0x80)) time += readVarint();  // return (c1 & 0x80) > 0
      continue;
    }
    const x = c & 0x7f;
    if (x === 0x4a) {
      // key off the running status note; readtrack2 returns 0 → delta follows
      events.push({ t: time, type: 'off', ch, note: statusNote });
      time += readVarint();
      continue;
    }
    if (x === 0x4b) {
      // key off the running status note; readtrack2 returns 1 → next event is
      // decoded with NO delta (same tick). B.KDT and 269 other real events
      // rely on this.
      events.push({ t: time, type: 'off', ch, note: statusNote });
      continue;
    }
    if (x === 0x7f) {
      // end of track: consumes one data byte (readtrack2 case 0x7F: c1 = egetc)
      rd('end-of-track data byte');
      return { events, endTick: time };
    }
    const d = rd('data byte');
    const chained = (d & 0x80) !== 0;  // readtrack2: return (c1 & 0x80) > 0
    const dv = d & 0x7f;
    if (x === 0x46) {
      // channel select: p.midi_ch_27 = (c1 & 0xF) (+ song slot offset, 0 here).
      // No MIDI event is emitted — the new channel shows up in the status
      // bytes of the following events.
      ch = dv & 0x0f;
    } else if (x === 0x47) {
      // tempo: tempo_inc = ((c1 & 0x7F)*2)+2, applied to ALL tracks by the
      // driver; exported as a SetTempo meta in this track.
      events.push({ t: time, type: 'tempo', T: (dv * 2) + 2 });
    } else if (x === 0x48) {
      // pitch bend: driver calls pitch_bend(ch, 0, c1&0x7F) — c1 is the MSB
      events.push({ t: time, type: 'bend', ch, msb: dv });
    } else if (x === 0x49) {
      events.push({ t: time, type: 'pc', ch, prog: dv });
    } else {
      // default: control change, VERBATIM (chanmessage(p, 0xB0|ch, c&0x7F, c1&0x7F))
      events.push({ t: time, type: 'cc', ch, ctrl: x, val: dv });
      // KDT loop markers (chanmessage case 0xB0: c1===0x63 && c2===0x14/0x1E
      // sets loop_start_flag in KDT mode). Raw CCs are ALWAYS emitted above;
      // additionally flag the positions as MIDI marker metas on request.
      if (wantMarkers && x === 0x63 && dv === 0x14) events.push({ t: time, type: 'marker', name: 'LoopStart' });
      else if (wantMarkers && x === 0x63 && dv === 0x1e) events.push({ t: time, type: 'marker', name: 'LoopEnd' });
    }
    if (!chained) time += readVarint();
  }
}

// ---------------------------------------------------------------------------
// tempo conversion
// ---------------------------------------------------------------------------
/**
 * Internal sequencer ticks per quarter note for a given tickdiv, i.e.
 * delta_time_conv() applied to `tickdiv` KDT ticks (one quarter). 480 → 120
 * (so 480/4), 384 → 96, etc. Unknown tickdivs get no conversion.
 */
function internalTicksPerQuarter(tickdiv) {
  switch (tickdiv) {
    case 48: case 96: return 120;               // ×10/4, ×5/4 (delta_time_conv)
    case 192: return 96; case 240: return 120;  // ÷2
    case 288: return 96;  case 360: return 120; // ÷3
    case 384: return 96;  case 480: return 120; // ÷4
    case 768: return 96;  case 960: return 120;  // ÷8
    default: return tickdiv;                    // no conversion
  }
}

const clampToSmfTempo = (us) => Math.min(us, 0xffffff);

/**
 * 'game' mode — the ACTUAL PS1 timing. The sequencer consumes one internal
 * delta tick every time the per-track accumulator (tempo_14 += tempo_inc,
 * u8 wrap at 0x100) overflows, i.e. at 577.8704 × T/256 internal ticks/s.
 * One quarter note = internalTicksPerQuarter(tickdiv) internal ticks, so
 *   quarter [s] = internalTPQ × 256 / (577.8704 × T)
 *   us/quarter  = round(1e6 × internalTPQ × 256 / (577.8704 × T))
 *
 * NOTE: the task brief (and WORKLOG) write this as
 *   "round(60e6 × 120 × 256 / (577.8704 × T))" — the "60e6" there is a typo
 * for "1e6": numerically 1e6 × 120 × 256 = 60e6 × 512 (because 120×256/60 =
 * 512), and 60e6 × 120 × 256 is 60× too large — as written it would produce a
 * ~1.96 BPM default (30-second quarter notes), contradicting both the driver
 * physics and the byte-identical core verification. See midiExport.README.md
 * for the full derivation. For tickdiv 480, T=104: 511161 µs/quarter = 117.38 BPM.
 */
function gameTempoUs(T, tickdiv) {
  return clampToSmfTempo(Math.round((1e6 * internalTicksPerQuarter(tickdiv) * 256) / (SEQ_HZ * T)));
}

/**
 * 'intended' mode — the inverse of the driver's own SMF SetTempo conversion
 * (metaevent case 0x51: BPM = trunc(60e6/us); tempo_inc = trunc(100×BPM/115),
 * clamped to 255). Inverting: BPM = T × 115/100, so
 *   us/quarter = round(60e6 × 100 / (115 × T))
 * For tickdiv 480, T=104: 501672 µs/quarter ≈ 119.6 BPM (the composer's
 * ~120 BPM; 'game' plays the same file at 117.38 BPM — the PS1 sequencer's
 * 577.8704 Hz grid cannot hit 120 exactly).
 */
function intendedTempoUs(T) {
  return clampToSmfTempo(Math.round((60e6 * 100) / (115 * T)));
}

// ---------------------------------------------------------------------------
// SMF writing
// ---------------------------------------------------------------------------
const MThd = [0x4d, 0x54, 0x68, 0x64]; // 'MThd'
const MTrk = [0x4d, 0x54, 0x72, 0x6b]; // 'MTrk'

function writeMetaTempo(w, us) {
  w.u8(0xff); w.u8(0x51); w.u8(0x03);
  w.u8((us >>> 16) & 0xff); w.u8((us >>> 8) & 0xff); w.u8(us & 0xff);
}

/**
 * Export a KDT file to an SMF type-1 Uint8Array.
 *
 * options:
 *   ppq               output division (default: the file's tickdiv — deltas are
 *                     then preserved bit-exactly; a different ppq rescales every
 *                     event time as round(kdtTick × ppq / tickdiv))
 *   includeLoopMarkers emit "LoopStart"/"LoopEnd" marker metas at the KDT loop
 *                     CC positions (default true; raw CCs are always emitted)
 *   tempoMode          'game' (default, actual PS1 timing) | 'intended'
 *                     (driver's own inverse BPM mapping, ≈ nominal composer BPM)
 */
export function exportMidi(kdtBytes, options = {}) {
  if (options === null || typeof options !== 'object') fail('options must be an object');

  let u8;
  if (kdtBytes instanceof Uint8Array) u8 = kdtBytes;            // Node Buffer ok too
  else if (kdtBytes instanceof ArrayBuffer) u8 = new Uint8Array(kdtBytes);
  else { throw new TypeError('midiExport: kdtBytes must be a Uint8Array or ArrayBuffer'); }

  // ---- options ----
  const tempoMode = options.tempoMode ?? 'game';
  if (tempoMode !== 'game' && tempoMode !== 'intended') {
    fail(`unknown tempoMode ${JSON.stringify(tempoMode)} (use 'game' or 'intended')`);
  }
  const includeLoopMarkers = options.includeLoopMarkers !== false; // default true

  // ---- header + walk ----
  const hdr = parseKdtHeader(u8);

  const ppq = options.ppq ?? hdr.tickdiv;
  if (!Number.isInteger(ppq) || ppq < 1 || ppq > 0x7fff) {
    fail(`ppq must be an integer in 1..0x7FFF (got ${JSON.stringify(options.ppq)})`);
  }

  const tracks = new Array(hdr.trackCount);
  for (let i = 0; i < hdr.trackCount; i++) {
    tracks[i] = walkTrack(u8, hdr.offsets[i], hdr.sizes[i], i, includeLoopMarkers);
  }

  // ---- layerConfig baking (game BGM layer model, sd_call.c semantics) ----
  // For channels mapped to layers 1..7: drop the song's authored CC7 writes
  // (the in-game layer engine overrides them every frame) and emit the layer's
  // steady-state volume (127 enabled / 0 disabled) once at t=0. Layer-0
  // channels keep their authored CC7 (never overridden in-game) but get the
  // libsd hardware default CC7=127 pinned at t=0 (GM/SF2 players default to
  // 100 — a fidelity bug for channels with no authored CC7). Unknown songs
  // (no layer map) and AUTHORED mode: every channel is layer-0 — same 127
  // hardware-default pin on all 16 channels, all authored CC7 kept.
  // Row semantics identical to js/core/layers.js (VERBATIM g_Sd_SongLayerChannels).
  const layerConfig = options.layerConfig ?? null;
  if (layerConfig) {
    const row = layerConfig.row || null;
    const mask = layerConfig.mask ?? 0x7F;
    if (row && row.length >= 16 && !layerConfig.authored) {
      for (let i = 0; i < tracks.length; i++) {
        tracks[i].events = tracks[i].events.filter(
          (e) => !(e.type === 'cc' && e.ctrl === 7 && row[e.ch] !== 0));
      }
      const inject = [];
      for (let ch = 0; ch < 16; ch++) {
        const v = row[ch];
        if (v === 0) {
          // layer-0 channel: keep authored CC7, but pin the DEFAULT to 127 at
          // t=0 — libsd initializes mvol_3=127 while GM/SF2 players default
          // CC7 to 100 (an authored CC7 later in the song still overrides).
          inject.push({ t: 0, type: 'cc', ch, ctrl: 7, val: 127 });
          continue;
        }
        inject.push({ t: 0, type: 'cc', ch, ctrl: 7, val: (mask >> (v - 1)) & 1 ? 127 : 0 });
      }
      if (inject.length) tracks[0].events.unshift(...inject);
    } else {
      // No layer map (unknown song) or AUTHORED mode: every channel is
      // effectively layer-0 — pin the libsd hardware default CC7=127 at t=0
      // (authored CC7 events still override later; the HW engine plays the
      // same default, so this keeps authored mode faithful across engines).
      const inject = [];
      for (let ch = 0; ch < 16; ch++)
        inject.push({ t: 0, type: 'cc', ch, ctrl: 7, val: 127 });
      tracks[0].events.unshift(...inject);
    }
  }

  // ---- velocity warp: SpessaSynth (SF2 standard) scales note gain as
  // (vel/127)^2 while the PS1 driver scales LINEARLY (vel/127,
  // smf_io.c l_vol_C = l_vol * velo >> 7). Pre-warp v' = round(sqrt(127*v))
  // so a square-law player reproduces the game's linear dynamics.
  // (Measured empirically on our SF2s: SpessaSynth is square-law to <1%.)
  if (options.velocityWarp === 'linear') {
    for (let i = 0; i < tracks.length; i++) {
      for (const e of tracks[i].events) {
        if (e.type === 'on' && e.vel > 0) {
          e.vel = Math.max(1, Math.min(127, Math.round(Math.sqrt(127 * e.vel))));
        }
      }
    }
  }

  // first 0x47 across all tracks, ordered by (tick, track index) — its tempo
  // goes into the tempo-map track at tick 0. Driver default when absent: 104.
  let T0 = DEFAULT_TEMPO_INC;
  let bestT = Infinity, bestTrk = Infinity, found = false;
  for (let i = 0; i < tracks.length; i++) {
    for (const e of tracks[i].events) {
      if (e.type !== 'tempo') continue;
      if (!found || e.t < bestT || (e.t === bestT && i < bestTrk)) {
        found = true; bestT = e.t; bestTrk = i; T0 = e.T;
      }
    }
  }
  const tempoUs = (T) => (tempoMode === 'game' ? gameTempoUs(T, hdr.tickdiv) : intendedTempoUs(T));

  // event-time rescaling (identity when ppq === tickdiv — the default)
  const scale = (t) => (ppq === hdr.tickdiv ? t : Math.round((t * ppq) / hdr.tickdiv));

  // ---- write SMF ----
  const w = new ByteWriter(u8.length * 2 + 1024);
  w.bytes(MThd);
  w.u32be(6);                 // header length
  w.u16be(1);                 // format 1
  w.u16be(hdr.trackCount + 1);// +1: tempo-map track
  w.u16be(ppq);               // division

  // --- track 0: tempo map ---
  w.bytes(MTrk);
  let lenAt = w.len; w.u32be(0);
  let bodyStart = w.len;
  { // name
    const name = 'Tempo Map';
    w.varint(0); w.u8(0xff); w.u8(0x03); w.varint(name.length); w.ascii(name);
  }
  { // Time signature 4/4 at tick 0. KDT files carry no meter information —
    // 4/4 is the safe default (04/02 = 4/2², 24 clocks per click, 8 32nds
    // per quarter). Documented in the README.
    w.varint(0); w.u8(0xff); w.u8(0x58); w.u8(0x04); w.u8(0x04); w.u8(0x02); w.u8(24); w.u8(8);
  }
  { // SetTempo at tick 0 from the first 0x47 (default tempo_inc 104)
    w.varint(0); writeMetaTempo(w, tempoUs(T0));
  }
  { // end of track
    w.varint(0); w.u8(0xff); w.u8(0x2f); w.u8(0x00);
  }
  w.patchU32be(lenAt, w.len - bodyStart);

  // --- one SMF track per KDT track ---
  for (let i = 0; i < hdr.trackCount; i++) {
    const { events, endTick } = tracks[i];
    w.bytes(MTrk);
    lenAt = w.len; w.u32be(0);
    bodyStart = w.len;
    { // name: "Track N" (N = KDT track index; source filenames are unknown to a byte-level API)
      const name = `Track ${i}`;
      w.varint(0); w.u8(0xff); w.u8(0x03); w.varint(name.length); w.ascii(name);
    }
    let prev = 0; // last emitted output tick
    for (const e of events) {
      const t = scale(e.t);
      const delta = t - prev;
      if (delta < 0) fail(`internal error: negative delta on track ${i}`); // scale() is monotonic; unreachable
      w.varint(delta);
      prev = t;
      switch (e.type) {
        case 'on':    w.u8(0x90 | e.ch); w.u8(e.note); w.u8(e.vel); break;
        case 'off':   w.u8(0x80 | e.ch); w.u8(e.note); w.u8(0x00); break;   // driver: key_off(..., 0)
        case 'cc':    w.u8(0xb0 | e.ch); w.u8(e.ctrl); w.u8(e.val); break;  // verbatim controller numbers
        case 'pc':    w.u8(0xc0 | e.ch); w.u8(e.prog); break;
        case 'bend':  w.u8(0xe0 | e.ch); w.u8(0x00); w.u8(e.msb); break;    // driver: pitch_bend(ch, 0 /*LSB*/, c /*MSB*/)
        case 'tempo': writeMetaTempo(w, tempoUs(e.T)); break;               // FF 51 03 (delta already written)
        case 'marker': {
          // FF 06 len text — same tick as the CC it annotates (delta already written)
          w.u8(0xff); w.u8(0x06); w.varint(e.name.length); w.ascii(e.name);
          break;
        }
        default: fail(`internal error: unknown event type ${e.type}`);
      }
    }
    // End of Track at the 0x7F event's position (the driver stops the track
    // when readtrack2 sets mf_eof_flag; the 0x7F itself produces no sound).
    const endT = scale(endTick);
    const delta = endT - prev;
    if (delta < 0) fail(`internal error: negative end delta on track ${i}`);
    w.varint(delta);
    w.u8(0xff); w.u8(0x2f); w.u8(0x00);
    w.patchU32be(lenAt, w.len - bodyStart);
  }

  return w.done();
}
