// midiExport.test.mjs — mandatory test suite for js/export/midiExport.js (Task 2-a).
//
// Usage: node tests/node/midiExport.test.mjs
//
// Everything in this file is written INDEPENDENTLY of the export module:
//  - `walkKdtTrack` is a from-scratch KDT event walker based on the WORKLOG
//    "FORMAT SPECS FOR EXPORT MODULES" section, using the kdt-tool.py "running
//    flag" formulation (delta read only when the previous event did not chain).
//    The module instead mirrors the driver's readtrack2 return-value
//    formulation. Two different algorithms must agree on every event.
//  - `parseSmf` is a strict Standard MIDI File parser (chunk structure, varints,
//    full status bytes, End-of-Track required, no trailing garbage).
//
// Tests:
//   1. All 40 real KDT files export + strictly parse as valid SMF.
//   2. Round-trip event fidelity for all 40 files (notes/vels/channels/CCs/...).
//   3. Timing fidelity (absolute ticks) for UFO, B, T vs a reference simulation.
//   4. Golden hashes: deterministic across runs (table printed + pinned).
//   5. Extra edge cases: rejections, "KDT " variant, ppq rescale, tempo modes,
//      loop markers, input not mutated.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { exportMidi } from '../../js/export/midiExport.js';
import { SONG_LAYER_CHANNELS, LayerConfig } from '../../js/core/layers.js';

// ---------------------------------------------------------------------------
// environment
// ---------------------------------------------------------------------------
const SND_CANDIDATES = [
  process.env.KDT_SND_DIR,
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../../PoC/input/SND'),
  '/home/z/work/PoC/input/SND', '/home/z/work/ref/PoC/input/SND',
].filter(Boolean);
const SND = SND_CANDIDATES.find(existsSync);
if (!SND) { console.error('FATAL: KDT corpus not found'); process.exit(1); }
const KDT_FILES = readdirSync(SND).filter((f) => f.endsWith('.KDT')).sort();
if (KDT_FILES.length !== 40) { console.error(`FATAL: expected 40 KDT files, found ${KDT_FILES.length}`); process.exit(1); }
const loadKdt = (name) => new Uint8Array(readFileSync(`${SND}/${name}`));

// tiny assert framework ------------------------------------------------------
let failures = 0;
let checks = 0;
function check(cond, msg) {
  checks++;
  if (!cond) { failures++; console.error(`FAIL: ${msg}`); }
}
function eq(a, b, msg) {
  // a = actual, b = expected (message order: expected first, then actual)
  checks++;
  if (a !== b) { failures++; console.error(`FAIL: ${msg}: expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`); }
}
function deepEq(a, b, msg) {
  // a = actual, b = expected (JSON equality; NaN/null collapse is a known trap —
  // do not use it for float fields)
  checks++;
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) { failures++; console.error(`FAIL: ${msg}\n  expected: ${sb.slice(0, 400)}\n  actual:   ${sa.slice(0, 400)}`); }
}
const sha256 = (u8) => createHash('sha256').update(u8).digest('hex');

// ---------------------------------------------------------------------------
// INDEPENDENT KDT TRACK WALKER (kdt-tool.py "running" formulation)
// Spec (WORKLOG, verified against readtrack2 / smf_mid.c):
//   - deltas are varints read when the previous event did NOT chain;
//     the very first event of a track is preceded by a delta.
//   - event byte < 0x80: note; data byte = velocity (0x7F masked; 0 => note-off
//     of THIS event's note). bit7 of the velocity byte => chain.
//   - 0x80|x data:
//       x=0x46 channel select (c&0xF), no MIDI output; chain = bit7(data)
//       x=0x47 tempo, T=((data&0x7F)*2)+2; chain = bit7(data)
//       x=0x48 pitch bend; chain = bit7(data)
//       x=0x49 program change; chain = bit7(data)
//       x=0x4A note-off of running status note; NEVER chains (delta follows)
//       x=0x4B note-off of running status note; ALWAYS chains (no delta)
//       x=0x7F end of track (consumes one data byte)
//       other  -> control change; chain = bit7(data)
// ---------------------------------------------------------------------------
function walkKdtTrack(bytes, start, size, label) {
  let p = start;
  const end = start + size;
  const byte = () => {
    if (p >= end) throw new Error(`${label}: event data runs past track end (offset ${p}, track ends ${end})`);
    return bytes[p++];
  };
  const varint = () => {
    let c = byte();
    if (c === 0) return 0;
    let v = c;
    if (c & 0x80) {
      v = c & 0x7f;
      do { c = byte(); v = (v << 7) + (c & 0x7f); } while (c & 0x80);
    }
    return v >>> 0;
  };

  const events = [];
  let tick = 0;
  let running = false;      // true => next event fires at the current tick (no delta)
  let channel = 0;          // driver: SMF.midi_ch_27 starts 0 for every track
  let statusNote = 0;       // driver: SMF.status_value_25 starts 0
  let sawEof = false;

  while (!sawEof) {
    if (!running) tick += varint();          // delta (0 => same tick)
    const c = byte();
    if (c < 0x80) {
      // ---- note event ----
      const v = byte();
      if (v & 0x7f) events.push({ tick, kind: 'on', ch: channel, note: c, vel: v & 0x7f });
      else events.push({ tick, kind: 'off', ch: channel, note: c });
      statusNote = c;
      running = (v & 0x80) !== 0;
    } else {
      const x = c & 0x7f;
      if (x === 0x4a) {                       // key off running note; delta follows
        events.push({ tick, kind: 'off', ch: channel, note: statusNote });
        running = false;
      } else if (x === 0x4b) {                // key off running note; next event same tick
        events.push({ tick, kind: 'off', ch: channel, note: statusNote });
        running = true;
      } else {
        const d = byte();
        running = (d & 0x80) !== 0;
        const dv = d & 0x7f;
        if (x === 0x46) channel = dv & 0x0f;                    // channel select: no output
        else if (x === 0x47) events.push({ tick, kind: 'tempo', T: (dv * 2) + 2 });
        else if (x === 0x48) events.push({ tick, kind: 'bend', ch: channel, msb: dv });
        else if (x === 0x49) events.push({ tick, kind: 'pc', ch: channel, prog: dv });
        else if (x === 0x7f) { sawEof = true; running = false; }
        else events.push({ tick, kind: 'cc', ch: channel, ctrl: x, val: dv });
      }
    }
  }
  return { events, endTick: tick, consumed: p - start, sawEof };
}

// walk a whole KDT file (header parse done independently of the module too)
function walkKdtFile(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const form = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const trackCount = Math.min(dv.getUint32(12, true) >>> 0, 32);
  const tickdiv = dv.getUint32(8, true) >>> 0;
  const is1 = form === 'KDT1';
  const n = is1 ? trackCount : 32;                       // "KDT " always has the 32-entry table
  const sizes = [];
  for (let i = 0; i < n; i++) sizes.push(dv.getUint16(16 + i * 2, true));
  const dataStart = is1 ? 16 + trackCount * 2 : 0x50;
  const tracks = [];
  let off = dataStart;
  for (let i = 0; i < trackCount; i++) {
    const r = walkKdtTrack(bytes, off, sizes[i], `track ${i}`);
    tracks.push(r);
    off += sizes[i];
  }
  return { form, tickdiv, trackCount, sizes, dataStart, tracks };
}

// expected SMF channel events for a walked event list (mapping rules, spec'd)
// withTicks=false: [status, ch, d1, d2]; withTicks=true: [tick, status, ch, d1, d2]
function smfChannelEvents(events, withTicks = false) {
  const out = [];
  for (const e of events) {
    let t = null;
    if (e.kind === 'on') t = [0x90, e.ch, e.note, e.vel];
    else if (e.kind === 'off') t = [0x80, e.ch, e.note, 0];
    else if (e.kind === 'cc') t = [0xb0, e.ch, e.ctrl, e.val];
    else if (e.kind === 'pc') t = [0xc0, e.ch, e.prog, 0]; // parser uses d2=0 for 1-data messages
    else if (e.kind === 'bend') t = [0xe0, e.ch, 0, e.msb];
    // tempo & channel-select produce no channel event
    if (t) out.push(withTicks ? [e.tick, ...t] : t);
  }
  return out;
}

// tempo math (both modes), implemented independently here
const SEQ_HZ = 577.8704;                       // RCNT2 sequencer interrupt rate (WORKLOG, verified)
function internalTicksPerQuarter(tickdiv) {     // delta_time_conv (smf_mid.c) for ONE quarter note
  switch (tickdiv) {
    case 48: case 96: return 120;              // x10/4, x5/4
    case 192: return 96; case 240: return 120; // /2
    case 288: return 96;  case 360: return 120;// /3
    case 384: return 96;  case 480: return 120;// /4
    case 768: return 96;  case 960: return 120;// /8
    default: return tickdiv;                   // no conversion
  }
}
function gameTempoUs(T, tickdiv) {
  return Math.round((1e6 * internalTicksPerQuarter(tickdiv) * 256) / (SEQ_HZ * T));
}
function intendedTempoUs(T) {
  return Math.round((60e6 * 100) / (115 * T)); // driver: tempo_inc = trunc(100*BPM/115) => BPM = T*115/100
}

// ---------------------------------------------------------------------------
// STRICT SMF PARSER
// ---------------------------------------------------------------------------
function readVarAt(u8, p, what) {
  let v = 0, n = 0, c;
  do {
    c = u8[p++];
    if (++n > 4) throw new Error(`${what}: varint longer than 4 bytes at ${p - 1}`);
    v = (v << 7) + (c & 0x7f);
  } while (c & 0x80);
  return [v, p];
}

function parseSmf(u8) {
  const str = (o, n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(u8[o + i]); return s; };
  const u32be = (o) => (u8[o] << 24 | u8[o + 1] << 16 | u8[o + 2] << 8 | u8[o + 3]) >>> 0;
  const u16be = (o) => u8[o] << 8 | u8[o + 1];
  if (u8.length < 14) throw new Error(`SMF: too short (${u8.length} bytes)`);
  if (str(0, 4) !== 'MThd') throw new Error(`SMF: bad magic ${str(0, 4)}`);
  const hdrLen = u32be(4);
  if (hdrLen < 6) throw new Error(`SMF: MThd length ${hdrLen} < 6`);
  const format = u16be(8), ntrks = u16be(10), division = u16be(12);
  if (format !== 1) throw new Error(`SMF: format ${format} (expected 1)`);
  if (division <= 0 || division >= 0x8000) throw new Error(`SMF: bad division ${division}`);
  let pos = 8 + hdrLen;
  const tracks = [];
  for (let t = 0; t < ntrks; t++) {
    if (pos + 8 > u8.length || str(pos, 4) !== 'MTrk') throw new Error(`SMF: track ${t}: bad MTrk at ${pos}`);
    const len = u32be(pos + 4);
    const end = pos + 8 + len;
    if (end > u8.length) throw new Error(`SMF: track ${t}: chunk length ${len} runs past EOF`);
    let p = pos + 8, tick = 0, sawEot = false, name = null;
    const events = [];
    while (p < end) {
      if (sawEot) throw new Error(`SMF: track ${t}: event after End-of-Track`);
      const [delta, p2] = readVarAt(u8, p, `SMF track ${t}`);
      p = p2;
      tick += delta;
      const b = u8[p++];
      if (b < 0x80) throw new Error(`SMF: track ${t}: running status used (byte 0x${b.toString(16)}) — writer must emit full status bytes`);
      if (b === 0xff) {
        const type = u8[p++];
        const [mlen, p3] = readVarAt(u8, p, `SMF track ${t} meta len`);
        p = p3;
        if (p + mlen > end) throw new Error(`SMF: track ${t}: meta 0x${type.toString(16)} length ${mlen} runs past chunk end`);
        const data = u8.subarray(p, p + mlen);
        p += mlen;
        if (type === 0x2f) {
          if (mlen !== 0) throw new Error(`SMF: track ${t}: End-of-Track length ${mlen} != 0`);
          sawEot = true;
        } else if (type === 0x03) {
          name = str(p - mlen, mlen);
        }
        events.push({ tick, meta: type, data: Array.from(data) });
      } else if (b === 0xf0 || b === 0xf7) {
        const [slen, p4] = readVarAt(u8, p, `SMF track ${t} sysex len`);
        p = p4;
        if (p + slen > end) throw new Error(`SMF: track ${t}: sysex runs past chunk end`);
        p += slen;
        events.push({ tick, sysex: b });
      } else {
        const st = b & 0xf0, ch = b & 0x0f;
        let d1, d2 = 0;
        if (st === 0x80 || st === 0x90 || st === 0xa0 || st === 0xb0 || st === 0xe0) {
          d1 = u8[p++]; d2 = u8[p++];
        } else if (st === 0xc0 || st === 0xd0) {
          d1 = u8[p++];
        } else {
          throw new Error(`SMF: track ${t}: invalid status 0x${b.toString(16)} at ${p - 1}`);
        }
        if (p > end || d1 >= 0x80 || d2 >= 0x80) throw new Error(`SMF: track ${t}: bad data bytes for 0x${st.toString(16)} (d1=0x${d1.toString(16)} d2=0x${d2.toString(16)})`);
        events.push({ tick, status: st, ch, d1, d2 });
      }
    }
    if (!sawEot) throw new Error(`SMF: track ${t}: missing End-of-Track`);
    if (p !== end) throw new Error(`SMF: track ${t}: chunk length mismatch (parsed to ${p}, chunk ends ${end})`);
    tracks.push({ name, events, endTick: tick });
    pos = end;
  }
  if (pos !== u8.length) throw new Error(`SMF: ${u8.length - pos} trailing bytes after last track`);
  return { format, ntrks, division, tracks };
}

// channel events of an SMF track as [status, ch, d1, d2] tuples
const smfTuples = (tr) => tr.events.filter((e) => e.status !== undefined).map((e) => [e.status, e.ch, e.d1, e.d2]);
// channel events of an SMF track as [tick, status, ch, d1, d2]
const smfTimed = (tr) => tr.events.filter((e) => e.status !== undefined).map((e) => [e.tick, e.status, e.ch, e.d1, e.d2]);

// ---------------------------------------------------------------------------
// synthetic KDT builders
// ---------------------------------------------------------------------------
// correct varint (MSB-first 7-bit groups with continuation flags)
function varintBE(v) {
  if (v === 0) return [0x00];
  const groups = [];
  let x = v >>> 0;
  while (x > 0) { groups.push(x & 0x7f); x >>>= 7; if (groups.length > 5) throw new Error('varint too big'); }
  const out = [];
  for (let i = groups.length - 1; i >= 0; i--) out.push(i === 0 ? groups[i] : groups[i] | 0x80);
  return out;
}

/** Build a KDT file. tracks = array of byte arrays. */
function buildKdt(tracks, opts = {}) {
  const form = opts.form ?? 'KDT1';
  const tickdiv = opts.tickdiv ?? 480;
  const trackCount = tracks.length;
  const is1 = form === 'KDT1';
  const dataStart = is1 ? 16 + trackCount * 2 : 0x50;
  const total = dataStart + tracks.reduce((s, t) => s + t.length, 0);
  const out = new Uint8Array(total);
  out.set([...form].map((c) => c.charCodeAt(0)), 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(4, total, true);            // file size
  dv.setUint32(8, tickdiv, true);          // tickdiv
  dv.setUint32(12, trackCount, true);     // track count
  tracks.forEach((t, i) => dv.setUint16(16 + i * 2, t.length, true));
  let off = dataStart;
  for (const t of tracks) { out.set(t, off); off += t.length; }
  return out;
}

// ---------------------------------------------------------------------------
// TEST 1 — all 40 real files: export succeeds, strict-parse OK
// ---------------------------------------------------------------------------
function test1() {
  console.log('\n== TEST 1: export + strict SMF parse (40 real files) ==');
  for (const f of KDT_FILES) {
    const bytes = loadKdt(f);
    let smf;
    try {
      smf = exportMidi(bytes);
    } catch (e) {
      check(false, `${f}: exportMidi threw: ${e.message}`);
      continue;
    }
    check(smf instanceof Uint8Array, `${f}: exportMidi must return Uint8Array`);
    let parsed;
    try {
      parsed = parseSmf(smf);
    } catch (e) {
      check(false, `${f}: strict parse failed: ${e.message}`);
      continue;
    }
    const ref = walkKdtFile(bytes);
    eq(parsed.ntrks, ref.trackCount + 1, `${f}: ntrks (KDT ${ref.trackCount} + 1 tempo map)`);
    eq(parsed.division, ref.tickdiv, `${f}: division = tickdiv (default options)`);
    eq(parsed.tracks[0].name, 'Tempo Map', `${f}: track 0 name`);
    for (let i = 0; i < ref.trackCount; i++) {
      eq(parsed.tracks[i + 1].name, `Track ${i}`, `${f}: SMF track ${i + 1} name`);
      eq(ref.tracks[i].consumed, ref.sizes[i], `${f} KDT track ${i}: reference walk consumed exactly trackSize (${ref.sizes[i]})`);
      check(ref.tracks[i].sawEof, `${f} KDT track ${i}: reference walk saw 0x7F end marker`);
    }
  }
  console.log(`   ${KDT_FILES.length} files exported + parsed`);
}

// ---------------------------------------------------------------------------
// TEST 2 — round-trip event fidelity (all 40 files)
// ---------------------------------------------------------------------------
function test2(opts = {}, tag = 'default') {
  console.log(`\n== TEST 2: round-trip event fidelity [${tag}] (40 real files) ==`);
  for (const f of KDT_FILES) {
    const bytes = loadKdt(f);
    const ref = walkKdtFile(bytes);
    let smf;
    try { smf = exportMidi(bytes, opts); } catch (e) { check(false, `${f}: exportMidi threw: ${e.message}`); continue; }
    let parsed;
    try { parsed = parseSmf(smf); } catch (e) { check(false, `${f}: strict parse failed: ${e.message}`); continue; }

    for (let i = 0; i < ref.trackCount; i++) {
      const got = smfTuples(parsed.tracks[i + 1]);
      const want = smfChannelEvents(ref.tracks[i].events);
      deepEq(got, want, `${f} KDT track ${i}: channel events (kind/channel/data, in order)`);
    }

    // tempo metas inside KDT tracks
    const mode = opts.tempoMode ?? 'game';
    for (let i = 0; i < ref.trackCount; i++) {
      const want = ref.tracks[i].events.filter((e) => e.kind === 'tempo')
        .map((e) => (mode === 'game' ? gameTempoUs(e.T, ref.tickdiv) : intendedTempoUs(e.T)));
      const got = parsed.tracks[i + 1].events.filter((e) => e.meta === 0x51)
        .map((e) => (e.data[0] << 16) | (e.data[1] << 8) | e.data[2]);
      deepEq(got, want, `${f} KDT track ${i}: SetTempo values (${mode} mode)`);
    }

    // first-track tempo map: SetTempo at tick 0 = earliest 0x47 (by tick, then track), default T=104
    let first = null;
    for (let i = 0; i < ref.trackCount; i++)
      for (const e of ref.tracks[i].events)
        if (e.kind === 'tempo' && (first === null || e.tick < first.tick || (e.tick === first.tick && i < first.trk)))
          first = { tick: e.tick, T: e.T, trk: i };
    const T0 = first ? first.T : 104;
    const us0 = mode === 'game' ? gameTempoUs(T0, ref.tickdiv) : intendedTempoUs(T0);
    const tempoMap = parsed.tracks[0].events.filter((e) => e.meta === 0x51);
    eq(tempoMap.length, 1, `${f}: tempo map has exactly 1 SetTempo`);
    if (tempoMap.length === 1) {
      eq(tempoMap[0].tick, 0, `${f}: tempo map SetTempo at tick 0`);
      eq((tempoMap[0].data[0] << 16) | (tempoMap[0].data[1] << 8) | tempoMap[0].data[2], us0, `${f}: tempo map value (T=${T0}, ${mode})`);
    }
    // time signature 4/4 at 0
    const ts = parsed.tracks[0].events.filter((e) => e.meta === 0x58);
    eq(ts.length, 1, `${f}: exactly one time signature`);
    if (ts.length === 1) deepEq(ts[0].data, [4, 2, 24, 8], `${f}: time signature 4/4 (04/02/18/08)`);

    // loop markers
    const markers = (t) => parsed.tracks[t].events.filter((e) => e.meta === 0x06).map((e) => [e.tick, String.fromCharCode(...e.data)]);
    const wantMarkers = [];
    for (let i = 0; i < ref.trackCount; i++)
      for (const e of ref.tracks[i].events)
        if (e.kind === 'cc' && e.ctrl === 0x63 && e.val === 0x14) wantMarkers.push([i, e.tick, 'LoopStart']);
        else if (e.kind === 'cc' && e.ctrl === 0x63 && e.val === 0x1e) wantMarkers.push([i, e.tick, 'LoopEnd']);
    if (opts.includeLoopMarkers !== false) {
      const gotAll = [];
      for (let t = 1; t <= ref.trackCount; t++) for (const m of markers(t)) gotAll.push([t - 1, m[0], m[1]]);
      deepEq(gotAll, wantMarkers, `${f}: LoopStart/LoopEnd marker metas at CC positions`);
    } else {
      for (let t = 0; t <= ref.trackCount; t++) eq(markers(t).length, 0, `${f}: no marker metas when includeLoopMarkers=false (track ${t})`);
    }
  }
}

// ---------------------------------------------------------------------------
// TEST 3 — timing fidelity: absolute ticks of every event, UFO/B/T
// ---------------------------------------------------------------------------
function test3() {
  console.log('\n== TEST 3: timing fidelity — absolute ticks (UFO, B, T) ==');
  for (const f of ['UFO.KDT', 'B.KDT', 'T.KDT']) {
    const bytes = loadKdt(f);
    const ref = walkKdtFile(bytes);
    const parsed = parseSmf(exportMidi(bytes));
    for (let i = 0; i < ref.trackCount; i++) {
      const want = smfChannelEvents(ref.tracks[i].events, true);
      const got = smfTimed(parsed.tracks[i + 1]);
      deepEq(got, want, `${f} track ${i}: channel events with absolute ticks`);
      eq(parsed.tracks[i + 1].endTick, ref.tracks[i].endTick, `${f} track ${i}: End-of-Track tick`);
    }
    const nOn = ref.tracks.reduce((s, t) => s + t.events.filter((e) => e.kind === 'on').length, 0);
    const nOff = ref.tracks.reduce((s, t) => s + t.events.filter((e) => e.kind === 'off').length, 0);
    console.log(`   ${f}: ${ref.trackCount} tracks, ${nOn} note-ons, ${nOff} note-offs — all absolute ticks match`);
  }
}

// ---------------------------------------------------------------------------
// TEST 4 — golden hashes, deterministic across runs
// ---------------------------------------------------------------------------
const GOLDEN = [
  ["A2.KDT", "ccc18c560556ea0f9a01800280b7ad566f02fc03bc89e2a89688bde6dcc86b71"],
  ["B.KDT", "a9c49a1035b1c54e38f0f16c760720f0dadd2636dc9298e4529b8b5c739ae670"],
  ["B2.KDT", "fd4098e8cb6979f7d8716929912dd9a510822b13a88439b86648f9e88a622c1d"],
  ["C.KDT", "e457e50412a5d8f644215bc483cf002a0030251ad1dec847ff96c565ea7ad36d"],
  ["C2.KDT", "f35fda9d33747555143f35794ea123c03d572f1da6614f2e509ec19f8eed3cb3"],
  ["D.KDT", "6c7b880deb254fad1d7c283da22e3484aa4dbeeeaad92399674cfd759c5329d2"],
  ["D2.KDT", "e2f50db9a0cca82c78608371f9df944d0990d569049901d850e87522970949a5"],
  ["E.KDT", "00de822f2eee44fad65029b0a3e50b323734cfb42bc917a7779d22f914dbab43"],
  ["E2.KDT", "1b8d84286fa50e260be04eb0f144a8351c0c21f41372ecc30fc08ae96a05bebc"],
  ["F.KDT", "cf19266ce5d5c32a9143b0fe0ec5a618f3b85e71db20168079567e26909d3fbf"],
  ["F2.KDT", "081fb5aedccb741fd06962ec646173f89dc6a5306c63e307e9303b993fda0e5c"],
  ["G.KDT", "8106de6fbfa1e9ccb7e2128806065272af40d6ee6d8b0267f41bca2997b1601f"],
  ["G2.KDT", "c8a80d80d7056f86b8799b553d0626be1ffcd667530fdde08c5eb3c931eb5425"],
  ["H.KDT", "ab0d5819bf848683eef65b0d591ca80955a2ba3c47e975c90e13448287fbf1b1"],
  ["H2.KDT", "64c1113d0061c28bb1c0ffcd16e7c14cc7742d86b144d6863691529379d73ba4"],
  ["I.KDT", "8d47c93e384184224e0dd1372a02140414db573b8b9d158fd1a461eaf1bab12e"],
  ["J.KDT", "a397635caef5b65ebe2c524105967ee0756305ce874d9eecc88e41e48b6c3a40"],
  ["J2.KDT", "d8f08c10dd05d6de62d12d42a2351c3c84b7d3b45b614ef1baad9b1f720ebaf2"],
  ["K.KDT", "ecb94e39f6466fd3870648e4b068c45810931b5fd869afebed7718beb883498d"],
  ["K2.KDT", "bf8cfbf31cdf748889978614a515571b34cc355059ca3eeb82b7aedb5bbc82f3"],
  ["L.KDT", "e40a8f1eae25cdd49008e7488534b5db444021a0f91d195b39964d475a4188ce"],
  ["M.KDT", "558916fc3fb0cd661d23ccc3d49520ed62af35ada0b363348ac591d0827f19d4"],
  ["N.KDT", "ad8d49166bc08c0d2ba604972d70b74bd4e1cf8510913f29470e4e9362655af2"],
  ["O.KDT", "7bea0e815217617dd92e4f21bb9951e0342fbd8bbe96bfdff9e96bc9a1f1924e"],
  ["P.KDT", "d5c3b0e03b067433fae5314162fc7f7385d734aea4f408ac94e8c0a601842aae"],
  ["Q.KDT", "456d60b78c0ae3a989e73cb321049aa55d61f4e9e2dcacd3f2409645cb881461"],
  ["R.KDT", "3884e9cb88d6a3eff93de45fa8caf01eac9a71ba3741ba120dc21b9b571294d0"],
  ["S.KDT", "12600e50405e7303299fc562a5c301cefab34513f69234bbf30532315db9c552"],
  ["T.KDT", "8e424fe72e74cd030d3e49e55df1b4c9c32cecfddf2c41ca9fe9b84101841ff1"],
  ["T2.KDT", "118b426e88ca47f0c016c6a14cf0b145019467e638c00f5faebde6efe0d09679"],
  ["U.KDT", "2ea44e094dd0c7d8e270ba1c7c03f3d2f4bdd640d51b08d741261d34721e8fb1"],
  ["UFO.KDT", "6fcf8116b1c5db6a530933359c83f24d143138817de53e4faaf605e3e19f18da"],
  ["V.KDT", "15f12b5527116fd5cc8f326826c0a221b354698b43024bf8abb1fd2d8fbd151f"],
  ["W2.KDT", "46acb09d5765c5ae682583938ed76cc0fc80c74007055d1a984f1ec8e00ab600"],
  ["X.KDT", "121d51536bb0c48e6a32b1bad79c1e1492d8dde1adac85aaf78965f729ff3bef"],
  ["Y.KDT", "d98efca3083a6a5d71a957e2781f501aa635ff691444a140a5ad201339447a0f"],
  ["Z.KDT", "ebc4ac617088626e697a3b62ccdcc4353eab7fa8ee88a3063d2d55513241df9d"],
  ["Z2.KDT", "61f616eaa32c66dc8d5f1de9def7c76264d0bc0682194fde384d836d8e3f5495"],
  ["Z3.KDT", "0abfbfc823c798b939ac737d8360668bc3a5ceee8fb1844333875970b8d3f07a"],
  ["Z4.KDT", "578e70b5650dc87a3eb15e27ee055d64c5353cbadcd1f00a2b042510793d683f"],
];

function test4() {
  console.log('\n== TEST 4: golden hashes / determinism ==');
  const run = () => KDT_FILES.map((f) => [f, sha256(exportMidi(loadKdt(f)))]);
  const a = run();
  const b = run();
  deepEq(b, a, 'second export run differs from first (non-deterministic!)');
  if (GOLDEN) deepEq(a, GOLDEN, 'golden hash table changed (regression or intentional format change)');
  console.log('   file        sha256(exportMidi)');
  for (const [f, h] of a) console.log(`   ${f.padEnd(10)} ${h}`);
}

// ---------------------------------------------------------------------------
// TEST 5 — edge cases
// ---------------------------------------------------------------------------
function test5() {
  console.log('\n== TEST 5: edge cases ==');

  const rejects = (label, bytes, opts) => {
    try {
      exportMidi(bytes, opts);
      check(false, `${label}: expected throw, got result`);
    } catch (e) {
      check(e instanceof Error && e.message.length > 5, `${label}: threw Error with message: ${e.message}`);
    }
  };

  // --- rejections ---
  rejects('empty', new Uint8Array(0));
  rejects('8 bytes', new Uint8Array(8));
  const ufo = loadKdt('UFO.KDT');
  rejects('bad magic (form[3])', (() => { const b = ufo.slice(); b[3] = 0x58; return b; })());
  rejects('bad magic (form[0])', (() => { const b = ufo.slice(); b[0] = 0x58; return b; })());
  rejects('tickdiv 0', (() => { const b = ufo.slice(); new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(8, 0, true); return b; })());
  rejects('0 tracks', (() => { const b = ufo.slice(); new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(12, 0, true); return b; })());
  rejects('size field > file', (() => { const b = ufo.slice(); new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(4, 0x7fffffff, true); return b; })());
  rejects('track size past EOF', (() => { const b = ufo.slice(); new DataView(b.buffer, b.byteOffset, b.byteLength).setUint16(16, 0x7fff, true); return b; })());
  rejects('bad tempoMode', ufo, { tempoMode: 'bogus' });
  rejects('bad tempoMode type', ufo, { tempoMode: 3 });
  rejects('ppq 0', ufo, { ppq: 0 });
  rejects('ppq too big', ufo, { ppq: 0x8000 });
  // 0x4A as last event: driver reads a delta varint after it -> runs past track end
  rejects('event runs past track end', buildKdt([new Uint8Array([0x00, 0xca, 0xff, 0x00])]));
  // note event cut in the middle (no velocity byte / no EOF marker)
  rejects('truncated track', buildKdt([new Uint8Array([0x05, 0x3c, 0x40, 0xca])]));

  // --- accepted ArrayBuffer input ---
  {
    const smf = exportMidi(ufo.buffer);
    check(smf instanceof Uint8Array, 'ArrayBuffer input accepted');
  }

  // --- input not mutated ---
  {
    const before = sha256(ufo);
    exportMidi(ufo, { ppq: 96, tempoMode: 'intended' });
    eq(sha256(ufo), before, 'exportMidi must not mutate its input');
  }

  // --- "KDT " 0x50 variant + hand-computed chaining case ---
  {
    // track 0 (chaining; hand-computed below):
    //   t=10: channel select 0 [C6 80: no output, chained]
    //        on(60, 0x51) [vel byte 0xD1: vel 81 + chain]
    //        off(60) [0x4B: chain]
    //        on(64, 100) [vel byte 0x64: no chain -> delta follows]
    //   t=15: off(64) [0x4A on statusNote=64 -> delta follows]
    //        delta 0x00 then EOF marker -> End-of-Track at t=15
    const trk0 = [
      ...varintBE(10), 0xc6, 0x80,   // 0x46 channel select, data 0x80 (ch=0, chained)
      0x3c, 0xd1,                    // note 60, vel byte 0xD1 (vel 0x51, chained)
      0xcb,                          // 0x4B: key off statusNote(60), chained
      0x40, 0x64,                    // note 64, vel 100 (not chained)
      ...varintBE(5), 0xca,          // delta 5, 0x4A: key off statusNote(64)
      0x00,                          // delta 0 (0x4A never chains)
      0xff, 0x00,                    // 0x7F end of track + data byte
    ];
    // track 1: program/bend/loop CCs on channel 6
    //   t=0: ch select 6 [C6 86, chained]
    //        prog 0x33 [C9 B3, chained]
    //        bend msb 0x70 [E8 70, not chained -> delta]
    //        CC 0x63=0x14 loop start [E3 14, not chained -> delta]
    //   t=3: CC 0x63=0x1E loop end [E3 1E, not chained -> delta]
    //        CC 0x06=0x7F loop count [86 7F, not chained -> delta]
    //        delta 0 then EOF -> End-of-Track at t=3
    const trk1 = [
      ...varintBE(0), 0xc6, 0x86,    // 0x46 channel select, data 0x86 (ch=6, chained)
      0xc9, 0xb3,                    // 0x49 program 0x33, data 0xB3 (chained)
      0xc8, 0x70,                    // 0x48 pitch bend msb 0x70 (not chained)
      0x00, 0xe3, 0x14,              // delta 0; CC 0x63=0x14 (loop start, not chained)
      ...varintBE(3), 0xe3, 0x1e,    // delta 3; CC 0x63=0x1E (loop end, not chained)
      0x00, 0x86, 0x7f,              // delta 0; CC 0x06=0x7F (loop count, not chained)
      0x00, 0xff, 0x00,              // delta 0; EOF
    ];
    const mk = () => [new Uint8Array(trk0), new Uint8Array(trk1)];
    const kdt1 = buildKdt(mk(), { form: 'KDT1' });
    const kdtS = buildKdt(mk(), { form: 'KDT ' });
    const p1 = parseSmf(exportMidi(kdt1));
    const pS = parseSmf(exportMidi(kdtS));
    eq(pS.ntrks, 3, '"KDT " variant: 2 KDT tracks + tempo map');
    deepEq(smfTuples(pS.tracks[1]), smfTuples(p1.tracks[1]), '"KDT " vs KDT1 track 0 events');
    deepEq(smfTuples(pS.tracks[2]), smfTuples(p1.tracks[2]), '"KDT " vs KDT1 track 1 events');
    deepEq(pS.tracks[1].events.map((e) => e.tick), p1.tracks[1].events.map((e) => e.tick), '"KDT " vs KDT1 track 0 ticks');

    // hand-computed event stream for track 0 (the chaining rules):
    deepEq(p1.tracks[1].events.filter((e) => e.status !== undefined),
      [
        { tick: 10, status: 0x90, ch: 0, d1: 60, d2: 0x51 },
        { tick: 10, status: 0x80, ch: 0, d1: 60, d2: 0 },
        { tick: 10, status: 0x90, ch: 0, d1: 64, d2: 100 },
        { tick: 15, status: 0x80, ch: 0, d1: 64, d2: 0 },
      ], 'synthetic chaining track 0: hand-computed event stream');
    eq(p1.tracks[1].endTick, 15, 'synthetic track 0: End-of-Track at tick 15');

    deepEq(smfTuples(p1.tracks[2]),
      [
        [0xc0, 6, 0x33, 0], [0xe0, 6, 0, 0x70], [0xb0, 6, 0x63, 0x14],
        [0xb0, 6, 0x63, 0x1e], [0xb0, 6, 0x06, 0x7f],
      ], 'synthetic track 1: program/bend/loop CCs (channel 6)');
    eq(p1.tracks[2].endTick, 3, 'synthetic track 1: End-of-Track at tick 3');
    const mk1 = p1.tracks[2].events.filter((e) => e.meta === 0x06).map((e) => [e.tick, String.fromCharCode(...e.data)]);
    deepEq(mk1, [[0, 'LoopStart'], [3, 'LoopEnd']], 'synthetic loop markers at correct ticks');
  }

  // --- default tempo when no 0x47 anywhere (T=104) ---
  {
    // delta 0; note-on(60, 0x40) [not chained -> delta]; delta 0; EOF marker
    const b = buildKdt([new Uint8Array([0x00, 0x3c, 0x40, 0x00, 0xff, 0x00])]);
    const p = parseSmf(exportMidi(b));
    const t = p.tracks[0].events.find((e) => e.meta === 0x51);
    eq((t.data[0] << 16) | (t.data[1] << 8) | t.data[2], gameTempoUs(104, 480), 'no-0x47 file: default tempo_inc 104 (game mode)');
    const pi = parseSmf(exportMidi(b, { tempoMode: 'intended' }));
    const ti = pi.tracks[0].events.find((e) => e.meta === 0x51);
    eq((ti.data[0] << 16) | (ti.data[1] << 8) | ti.data[2], intendedTempoUs(104), 'no-0x47 file: default tempo_inc 104 (intended mode)');
  }

  // --- ppq rescale: UFO at ppq 240 (tickdiv 480) ---
  {
    const bytes = loadKdt('UFO.KDT');
    const ref = walkKdtFile(bytes);
    const parsed = parseSmf(exportMidi(bytes, { ppq: 240 }));
    eq(parsed.division, 240, 'ppq option: division 240');
    for (let i = 0; i < ref.trackCount; i++) {
      const want = smfChannelEvents(ref.tracks[i].events, true).map(([t, ...tup]) => [Math.round((t * 240) / 480), ...tup]);
      deepEq(smfTimed(parsed.tracks[i + 1]), want, `UFO@ppq240 track ${i}: ticks = round(t*240/480)`);
      eq(parsed.tracks[i + 1].endTick, Math.round((ref.tracks[i].endTick * 240) / 480), `UFO@ppq240 track ${i}: EOT tick`);
    }
  }

  // --- intended vs game on real data differ (B.KDT T=102) ---
  {
    const bytes = loadKdt('B.KDT');
    const g = parseSmf(exportMidi(bytes, { tempoMode: 'game' }));
    const n = parseSmf(exportMidi(bytes, { tempoMode: 'intended' }));
    const gv = g.tracks[0].events.find((e) => e.meta === 0x51);
    const nv = n.tracks[0].events.find((e) => e.meta === 0x51);
    const gus = (gv.data[0] << 16) | (gv.data[1] << 8) | gv.data[2];
    const nus = (nv.data[0] << 16) | (nv.data[1] << 8) | nv.data[2];
    eq(gus, gameTempoUs(102, 480), 'B.KDT game mode tempo (T=102)');
    eq(nus, intendedTempoUs(102), 'B.KDT intended mode tempo (T=102)');
    check(gus !== nus, 'B.KDT: game and intended modes must differ');
    const gbpm = 60e6 / gus, nbpm = 60e6 / nus;
    check(gbpm > 100 && gbpm < 130 && nbpm > 100 && nbpm < 130, `B.KDT sanity BPMs: game ${gbpm.toFixed(2)}, intended ${nbpm.toFixed(2)}`);
    console.log(`   B.KDT (T=102): game ${gbpm.toFixed(2)} BPM (${gus} us/q), intended ${nbpm.toFixed(2)} BPM (${nus} us/q)`);
  }

  // --- loop markers disabled: CCs still verbatim, no FF 06 ---
  {
    const bytes = loadKdt('B.KDT');
    const ref = walkKdtFile(bytes);
    const parsed = parseSmf(exportMidi(bytes, { includeLoopMarkers: false }));
    for (let t = 0; t < parsed.tracks.length; t++)
      eq(parsed.tracks[t].events.filter((e) => e.meta === 0x06).length, 0, `B.KDT nomarkers: track ${t} has no FF 06`);
    for (let i = 0; i < ref.trackCount; i++) {
      const want = smfChannelEvents(ref.tracks[i].events);
      deepEq(smfTuples(parsed.tracks[i + 1]), want, `B.KDT nomarkers: track ${i} CCs verbatim`);
    }
  }
}

// ---------------------------------------------------------------------------
// TEST 6 — layer baking (game BGM layer model, sd_call.c semantics)
// ---------------------------------------------------------------------------
function test6() {
  console.log('\n== TEST 6: layer baking (game BGM layer model) ==');
  const bytes = loadKdt('B2.KDT');
  const ref = walkKdtFile(bytes);
  const row = SONG_LAYER_CHANNELS[3]; // B2 -> channel-set 3: ch1-5=L2, ch6-8=L1
  eq(row.filter((v) => v !== 0).length > 0, true, 'B2 row has layer channels');

  // all CC7 events in an exported MIDI: {tick, ch, val}, in event order
  const cc7Of = (smf) => {
    const out = [];
    for (let t = 0; t < smf.tracks.length; t++)
      for (const e of smf.tracks[t].events)
        if (e.status === 0xB0 && e.d1 === 7)
          out.push({ tick: e.tick, ch: e.ch, val: e.d2 });
    return out;
  };
  // ground truth: authored CC7 per channel from the independent KDT walk
  // (B2 authors CC7=0 on ch0..8 at tick 0 — the "reset" pattern)
  const authored = [];
  for (let t = 0; t < ref.trackCount; t++)
    for (const e of ref.tracks[t].events)
      if (e.kind === 'cc' && e.ctrl === 7) authored.push({ tick: e.tick, ch: e.ch, val: e.val });
  check(authored.length === 9 && authored.every((a) => a.tick === 0 && a.val === 0),
    `B2 authored CC7 ground truth (9x tick-0 reset, got ${authored.length})`);
  // last authored value at tick 0 per channel (hardware: applies after the default)
  const authored0 = {};
  for (const a of authored) if (a.tick === 0) authored0[a.ch] = a.val;

  // 1) baseline: no layerConfig -> authored CC7 verbatim, nothing injected
  {
    const got = cc7Of(parseSmf(exportMidi(bytes)));
    eq(got.length, authored.length, 'baseline: CC7 count == authored count (no injection)');
    deepEq(got.map((e) => [e.tick, e.ch, e.val]).sort(),
           authored.map((a) => [a.tick, a.ch, a.val]).sort(),
           'baseline: authored CC7 verbatim');
  }

  // 2) game model, all layers enabled (mask 0x7F)
  {
    const lc = new LayerConfig(3, 0x7F, false);
    const got = cc7Of(parseSmf(exportMidi(bytes, { layerConfig: lc })));
    const at0 = got.filter((e) => e.tick === 0);
    // 16 injections + authored-at-0 on layer-0 channels (ch0 only for B2)
    const wantKept = Object.keys(authored0).filter((ch) => row[ch] === 0).length;
    eq(at0.length, 16 + wantKept, `all-on: 16 injections + ${wantKept} kept authored-at-0`);
    for (let ch = 0; ch < 16; ch++) {
      const seq = at0.filter((e) => e.ch === ch);
      if (seq.length === 0) { check(false, `all-on: ch${ch} missing tick-0 CC7`); continue; }
      eq(seq[0].val, 127, `all-on: ch${ch} first tick-0 event is the 127 pin (hw default)`);
      if (row[ch] === 0 && ch in authored0) {
        eq(seq.length, 2, `all-on: layer-0 ch${ch} keeps its authored tick-0 CC7=${authored0[ch]}`);
        eq(seq[1].val, authored0[ch], `all-on: ch${ch} authored ${authored0[ch]} applies after the pin`);
      } else {
        eq(seq.length, 1, `all-on: ch${ch} (layer ${row[ch]}) has exactly the injection (authored dropped)`);
      }
    }
  }

  // 3) game model, layer 2 disabled (mask bit1 clear): steady-state final value
  //    at tick 0 per channel (authored-at-0 on layer-0 channels still wins)
  {
    const mask = 0x7F & ~(1 << 1);
    const lc = new LayerConfig(3, mask, false);
    const got = cc7Of(parseSmf(exportMidi(bytes, { layerConfig: lc })));
    const at0 = got.filter((e) => e.tick === 0);
    for (let ch = 0; ch < 16; ch++) {
      const seq = at0.filter((e) => e.ch === ch);
      const last = seq[seq.length - 1].val; // same-tick: last event wins
      const want = row[ch] === 0 ? (ch in authored0 ? authored0[ch] : 127)
                                 : ((mask >> (row[ch] - 1)) & 1 ? 127 : 0);
      eq(last, want, `layer2-off: ch${ch} (layer ${row[ch]}) final tick-0 value ${want}`);
    }
  }

  // 4) unknown song (row null): every channel is layer-0 -> 127 default pin,
  //    ALL authored CC7 kept (drops nothing)
  {
    const lc = new LayerConfig(0, 0x7F, false);
    check(lc.row === null, 'LayerConfig(0) has null row');
    const got = cc7Of(parseSmf(exportMidi(bytes, { layerConfig: lc })));
    eq(got.length, authored.length + 16, 'unknown song: authored CC7 all kept + 16 pins');
    const at0 = got.filter((e) => e.tick === 0);
    for (let ch = 0; ch < 16; ch++) {
      const seq = at0.filter((e) => e.ch === ch);
      eq(seq[0].val, 127, `unknown song: ch${ch} pinned to hw default 127`);
      if (ch in authored0)
        eq(seq[seq.length - 1].val, authored0[ch], `unknown song: ch${ch} authored ${authored0[ch]} still applies`);
    }
  }

  // 5) authored mode: same hardware-default pins as the unknown-song case
  //    (every channel is layer-0; HW plays libsd default 127, so the export
  //    must pin it — otherwise GM/SF2 players default CC7 to 100)
  {
    const lc = new LayerConfig(3, 0x7F, true);
    const got = cc7Of(parseSmf(exportMidi(bytes, { layerConfig: lc })));
    eq(got.length, authored.length + 16, 'authored mode: 16 hw-default pins + all authored kept');
    const at0 = got.filter((e) => e.tick === 0);
    for (let ch = 0; ch < 16; ch++) {
      const seq = at0.filter((e) => e.ch === ch);
      eq(seq[0].val, 127, `authored mode: ch${ch} pinned to hw default 127`);
      if (ch in authored0)
        eq(seq[seq.length - 1].val, authored0[ch], `authored mode: ch${ch} authored ${authored0[ch]} still applies`);
    }
  }

  // 6) synthetic: authored CC7=0 at a LATER tick on a layer-0 channel —
  //    the 127 pin at t=0 precedes it, authored 0 applies at its tick
  {
    const t = buildKdt([
      // track 0: tempo T=104 (dv=51) then EOF
      [0x00, 0xC7, 51, 0x00, 0xFF, 0x00],
      // track 1: select ch2@0; delta 1 -> CC7=0@1; delta 0 -> note-on(60,100)@1; delta 98 -> keyoff@99; EOF
      [0x00, 0xC6, 0x02, 0x01, 0x87, 0x00, 0x00, 0x3C, 0x64, 98, 0xCA, 0x00, 0xFF, 0x00],
    ]);
    const lc = new LayerConfig(0, 0x7F, false); // unknown -> all layer-0
    const got = cc7Of(parseSmf(exportMidi(t, { layerConfig: lc })));
    const ch2 = got.filter((e) => e.ch === 2);
    eq(ch2.length, 2, 'synthetic: ch2 has pin 127 + authored 0');
    eq(ch2[0].tick, 0, 'synthetic: pin at tick 0');
    eq(ch2[0].val, 127, 'synthetic: pin value 127');
    check(ch2[1].tick > 0 && ch2[1].val === 0, `synthetic: authored 0 at later tick (got t=${ch2[1].tick} v=${ch2[1].val})`);
  }
}

test1();
test2();
test2({ includeLoopMarkers: false }, 'no loop markers');
test2({ tempoMode: 'intended' }, 'intended tempo');
test3();
test4();
test5();
test6();

console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : 'FAILURES: ' + failures} (${checks} checks)`);
process.exit(failures === 0 ? 0 : 1);
