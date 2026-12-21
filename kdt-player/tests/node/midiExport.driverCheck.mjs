// midiExport.driverCheck.mjs — AUDIT: cross-check the MIDI export against the
// REAL driver (js/core/libsd.js — the verbatim smf_mid.c port, already verified
// byte-identical against the C harness for all 40 songs).
//
// For every KDT+VAB pair we drive the actual sequencer (midi_smf_main per RCNT2
// tick), record every event readtrack2 fires (key_on / key_off / chanmessage /
// program_change / pitch_bend) attributed to its track, and compare the per-
// track event streams with the exported MIDI file. The KDT loop-back (CC 0x63
// value 0x1E → loop_start_flag 1) is neutralised after the fact so one linear
// pass is played; everything else runs exactly as in-game.
//
// Usage: node tests/node/midiExport.driverCheck.mjs

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HwEngine } from '../../js/core/engine.js';
import { exportMidi } from '../../js/export/midiExport.js';

const SND = process.env.KDT_SND_DIR
  ? resolve(process.env.KDT_SND_DIR)
  : resolve(dirname(fileURLToPath(import.meta.url)), '../../../../PoC/input/SND');
if (!existsSync(SND)) { console.error('FATAL: corpus not found'); process.exit(1); }
const KDT_FILES = readdirSync(SND).filter((f) => f.endsWith('.KDT')).sort();

// minimal SMF channel-event extractor (per track: [status, ch, d1, d2] lists)
function smfChannelEvents(u8) {
  const str = (o, n) => { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(u8[o + i]); return s; };
  const u32be = (o) => (u8[o] << 24 | u8[o + 1] << 16 | u8[o + 2] << 8 | u8[o + 3]) >>> 0;
  const u16be = (o) => u8[o] << 8 | u8[o + 1];
  if (str(0, 4) !== 'MThd') throw new Error('not SMF');
  const ntrks = u16be(10);
  let pos = 8 + u32be(4);
  const tracks = [];
  for (let t = 0; t < ntrks; t++) {
    if (str(pos, 4) !== 'MTrk') throw new Error(`bad MTrk ${t}`);
    const end = pos + 8 + u32be(pos + 4);
    let p = pos + 8;
    const evs = [];
    while (p < end) {
      // varint delta
      let v = 0, c, n = 0;
      do { c = u8[p++]; v = (v << 7) + (c & 0x7f); } while (c & 0x80 && ++n < 4);
      const b = u8[p++];
      if (b === 0xff) { const ty = u8[p++]; let l = 0, cc2; do { cc2 = u8[p++]; l = (l << 7) + (cc2 & 0x7f); } while (cc2 & 0x80); p += l; continue; }
      if (b === 0xf0 || b === 0xf7) { let l = 0, cc2; do { cc2 = u8[p++]; l = (l << 7) + (cc2 & 0x7f); } while (cc2 & 0x80); p += l; continue; }
      const st = b & 0xf0, ch = b & 0x0f;
      if (st === 0xc0 || st === 0xd0) evs.push([st, ch, u8[p++], 0]);
      else evs.push([st, ch, u8[p++], u8[p++]]);
    }
    tracks.push(evs);
    pos = end;
  }
  return tracks;
}

const MAX_TICKS = 2_000_000;

let failures = 0;
const runFile = (name) => {
  const kdt = new Uint8Array(readFileSync(`${SND}/${name}`));
  const vab = new Uint8Array(readFileSync(`${SND}/${name.replace('.KDT', '.VAB')}`));

  const engine = new HwEngine();
  engine.load(kdt, vab);

  // ---- instrument the real driver ----
  const libsd = engine.libsd;
  const song = libsd.smf_song[0];
  const trackIdx = new Map();
  for (let i = 0; i < 32; i++) trackIdx.set(song.tracks_0[i], i);

  const log = [];       // {trk, [status, ch, d1, d2]}
  let inside = false;   // true only while readtrack2 is on the stack
  let curTrk = -1;
  const rec = (tuple) => { if (inside) log.push({ trk: curTrk, ev: tuple }); };

  const wrap = (obj, prop, fn) => {
    const orig = obj[prop].bind(obj);
    obj[prop] = (...a) => { fn(...a); return orig(...a); };
  };
  wrap(libsd, 'key_on', (chan, note, vel) => rec([0x90, chan & 0xf, note & 0x7f, vel & 0x7f]));
  wrap(libsd, 'key_off', (chan, note) => rec([0x80, chan & 0xf, note & 0x7f, 0]));
  wrap(libsd, 'program_change', (chan, prog) => rec([0xc0, chan & 0xf, prog & 0x7f, 0]));
  wrap(libsd, 'pitch_bend', (chan, lsb, msb) => rec([0xe0, chan & 0xf, lsb & 0x7f, msb & 0x7f]));
  wrap(libsd, 'chanmessage', (p, status, c1, c2) => {
    if ((status & 0xf0) === 0xb0) rec([0xb0, status & 0xf, c1 & 0x7f, c2 & 0x7f]);
  });
  // neutralise the KDT loop jump AFTER the CC has been processed, so the
  // driver plays one linear pass (the audit compares a single pass).
  const origChanmessage = libsd.chanmessage.bind(libsd);
  libsd.chanmessage = (...a) => {
    const r = origChanmessage(...a);
    if (song.loop_start_flag_52D === 1) song.loop_start_flag_52D = 0;
    return r;
  };
  const origReadtrack2 = libsd.readtrack2.bind(libsd);
  libsd.readtrack2 = (p) => {
    const was = inside;
    inside = true;
    curTrk = trackIdx.get(p);
    try { return origReadtrack2(p); } finally { inside = was; }
  };

  // ---- drive ----
  engine.play();
  let ticks = 0;
  while (ticks < MAX_TICKS && engine.status !== 3 /* SEQ_END */) { engine.tick(); ticks++; }

  // ---- compare with the export ----
  const exported = smfChannelEvents(exportMidi(kdt));
  const kdtTrackCount = exported.length - 1;
  const perTrack = new Map();
  for (const { trk, ev } of log) {
    if (!perTrack.has(trk)) perTrack.set(trk, []);
    perTrack.get(trk).push(ev);
  }
  const errs = [];
  if (ticks >= MAX_TICKS) errs.push(`driver did not reach SEQ_END within ${MAX_TICKS} ticks`);
  for (let i = 0; i < kdtTrackCount; i++) {
    const want = exported[i + 1];
    const got = perTrack.get(i) || [];
    const ws = JSON.stringify(want), gs = JSON.stringify(got);
    if (ws !== gs) {
      let d = -1;
      const n = Math.min(want.length, got.length);
      for (let k = 0; k < n; k++) if (JSON.stringify(want[k]) !== JSON.stringify(got[k])) { d = k; break; }
      if (d < 0) d = n;
      errs.push(`track ${i}: ${want.length} exported vs ${got.length} driver events; first diff at #${d}: export=${JSON.stringify(want[d])} driver=${JSON.stringify(got[d])}`);
    }
  }
  return { ticks, events: log.length, tracks: kdtTrackCount, errs };
};

console.log('driver cross-check: export vs REAL libsd readtrack2 (40 files)');
console.log('file        ticks  events  tracks  result');
let bad = 0;
for (const f of KDT_FILES) {
  let r;
  try { r = runFile(f); } catch (e) { r = { errs: [e.message], ticks: 0, events: 0, tracks: 0 }; }
  const ok = r.errs.length === 0;
  if (!ok) bad++;
  if (!ok) failures++;
  console.log(`${f.padEnd(10)} ${String(r.ticks).padStart(7)} ${String(r.events).padStart(7)} ${String(r.tracks).padStart(7)}  ${ok ? 'OK' : 'FAIL'}`);
  for (const e of r.errs) console.log(`            ${e}`);
}
console.log(failures === 0 ? '\nDRIVER CROSS-CHECK PASSED (all files, all tracks, every event identical)' : `\nDRIVER CROSS-CHECK FAILURES: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
