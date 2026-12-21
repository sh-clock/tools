// mp3Export.test.mjs — Node test for js/export/mp3Export.js (lamejs MP3 export).
// Usage: node tests/node/mp3Export.test.mjs
//
// Covers: 440 Hz sine encoding at 128/192/320 kbps (stereo 44.1 kHz), mono,
// other sample rates, MP3 frame-sync/size plausibility, decode verification
// via ffmpeg (if available), determinism, and argument validation.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodeMp3, MP3_SAMPLE_RATES } from '../../js/export/mp3Export.js';

// ---------------------------------------------------------------- harness ---
let passed = 0, failed = 0;
const failures = [];
function ok(cond, label, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    failures.push(label + (detail ? ` — ${detail}` : ''));
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function section(name) {
  console.log(`\n== ${name} ==`);
}
function kb(n) {
  return `${(n / 1024).toFixed(1)} KB`;
}

// ---------------------------------------------------------------- helpers ---
/** Interleaved Int16 sine wave. */
function makeSine(seconds, sampleRate, channels, freq = 440, amp = 0.4) {
  const n = Math.round(seconds * sampleRate);
  const pcm = new Int16Array(n * channels);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp * 32767);
    for (let c = 0; c < channels; c++) pcm[i * channels + c] = s;
  }
  return pcm;
}

/** Valid MP3 start: ID3v2 tag ("ID3") or MPEG frame sync (11 set bits). */
function hasValidSync(u8) {
  if (u8.length < 4) return false;
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true; // "ID3"
  return u8[0] === 0xff && (u8[1] & 0xe0) === 0xe0;
}

/** Parse a RIFF/WAVE buffer -> { channels, sampleRate, frames }. */
function parseWav(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 44 || buf[0] !== 0x52 || buf[1] !== 0x49) throw new Error('not a RIFF file');
  let off = 12, channels = 0, sampleRate = 0, bits = 0, frames = 0;
  while (off + 8 <= buf.length) {
    const tag = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
    const size = dv.getUint32(off + 4, true);
    if (tag === 'fmt ') {
      channels = dv.getUint16(off + 8 + 2, true);
      sampleRate = dv.getUint32(off + 8 + 4, true);
      bits = dv.getUint16(off + 8 + 14, true);
    } else if (tag === 'data') {
      frames = size / ((bits / 8) * channels);
      break;
    }
    off += 8 + size + (size & 1);
  }
  return { channels, sampleRate, frames, bits };
}

/** Decode mp3 bytes -> { clean, durationSec, channels, sampleRate } via ffmpeg,
 *  or null if ffmpeg is unavailable. */
function ffmpegDecode(mp3Bytes, fileBase) {
  if (!ffmpegPath) return null;
  const mp3Path = join(tmpDir, `${fileBase}.mp3`);
  const wavPath = join(tmpDir, `${fileBase}.wav`);
  writeFileSync(mp3Path, mp3Bytes);
  const res = spawnSync(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp3Path, wavPath],
    { encoding: 'utf8', timeout: 30000 }
  );
  return {
    clean: res.status === 0 && !res.stderr.trim(),
    status: res.status,
    stderr: res.stderr.trim(),
    wav: res.status === 0 ? parseWav(new Uint8Array(readFileSync(wavPath))) : null,
  };
}

function which(bin) {
  const res = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 10000 });
  return res.error ? null : bin;
}

const ffmpegPath = which('ffmpeg');
if (!ffmpegPath) {
  // ffmpeg is the reference decoder for this suite — like the flac CLI it
  // must be PRESENT; a missing decoder is a loud failure, not a silent skip
  // (audit agent D finding 4).
  console.error('FATAL: no ffmpeg on PATH — the MP3 decode verification requires it');
  process.exit(1);
}
const tmpDir = mkdtempSync(join(tmpdir(), 'kdt-mp3-'));

// =============================================================== 1. surface ==
section('module surface');
ok(typeof encodeMp3 === 'function', 'encodeMp3 is exported');
ok(
  [44100, 48000, 32000, 24000, 22050, 16000, 11025, 8000].every((r) => MP3_SAMPLE_RATES.has(r)),
  'MP3_SAMPLE_RATES export lists the 8 standard rates'
);

// ==================================================== 2. stereo 44.1k sine ==
section('440 Hz sine, 3 s, stereo, 44100 Hz — 128/192/320 kbps');
const stereo3s = makeSine(3, 44100, 2);
const results = {};
for (const kbps of [128, 192, 320]) {
  const mp3 = encodeMp3(stereo3s, 44100, 2, { bitrate: kbps });
  results[kbps] = mp3;
  const expectedBytes = (kbps * 1000 * 3) / 8; // CBR: kbps/8 bytes per second
  const ratio = mp3.length / expectedBytes;
  ok(mp3.length > 0, `${kbps} kbps: output non-empty (${kb(mp3.length)})`);
  ok(hasValidSync(mp3), `${kbps} kbps: starts with valid MP3 frame sync or ID3`);
  ok(
    ratio > 0.8 && ratio < 1.2,
    `${kbps} kbps: size plausible (${kb(mp3.length)} vs expected ${kb(expectedBytes)}, ratio ${ratio.toFixed(3)})`
  );
}
ok(
  results[128].length < results[192].length && results[192].length < results[320].length,
  'CBR sizes increase monotonically with bitrate',
  `${results[128].length} < ${results[192].length} < ${results[320].length}`
);

// ------------------------------------------------- decode verification ------
if (ffmpegPath) {
  section(`decode verification (ffmpeg ${spawnSync(ffmpegPath, ['-version'], { encoding: 'utf8' }).stdout.split(' ')[2]})`);
  for (const kbps of [128, 192, 320]) {
    const d = ffmpegDecode(results[kbps], `stereo${kbps}`);
    ok(d.clean, `${kbps} kbps: ffmpeg decodes with no errors (exit ${d.status}${d.stderr ? ', stderr: ' + d.stderr.split('\n')[0] : ''})`);
    const dur = d.wav.frames / d.wav.sampleRate;
    ok(
      Math.abs(dur - 3) <= 0.1,
      `${kbps} kbps: decoded duration ${dur.toFixed(3)} s ≈ 3.0 s (±0.1)`
    );
    ok(
      d.wav.channels === 2 && d.wav.sampleRate === 44100,
      `${kbps} kbps: decoded as ${d.wav.channels}ch @ ${d.wav.sampleRate} Hz (expected 2 @ 44100)`
    );
  }
}

// ============================================================= 3. mono test ==
section('440 Hz sine, 2 s, mono, 44100 Hz @ 128 kbps');
const mono2s = makeSine(2, 44100, 1);
const monoMp3 = encodeMp3(mono2s, 44100, 1, { bitrate: 128 });
ok(monoMp3.length > 0, `mono: output non-empty (${kb(monoMp3.length)})`);
ok(hasValidSync(monoMp3), 'mono: valid frame sync');
ok(
  Math.abs(monoMp3.length / ((128 * 1000 * 2) / 8) - 1) < 0.2,
  `mono: size plausible (${kb(monoMp3.length)} vs ~${kb((128 * 1000 * 2) / 8)})`
);
if (ffmpegPath) {
  const d = ffmpegDecode(monoMp3, 'mono128');
  ok(d.clean, 'mono: ffmpeg decodes with no errors');
  const dur = d.wav.frames / d.wav.sampleRate;
  ok(Math.abs(dur - 2) <= 0.1, `mono: decoded duration ${dur.toFixed(3)} s ≈ 2.0 s (±0.1)`);
  ok(d.wav.channels === 1, `mono: decoded as ${d.wav.channels} channel(s)`);
}

// ================================================= 4. other sample rates ====
section('other sample rates (MPEG-2 @ 22050, MPEG-1 @ 48000)');
const m22 = encodeMp3(makeSine(1.5, 22050, 1), 22050, 1, { bitrate: 64 });
ok(m22.length > 0 && hasValidSync(m22), `22050 Hz mono @64 kbps: non-empty, valid sync (${kb(m22.length)})`);
const s48 = encodeMp3(makeSine(1, 48000, 2), 48000, 2, { bitrate: 192 });
ok(s48.length > 0 && hasValidSync(s48), `48000 Hz stereo @192 kbps: non-empty, valid sync (${kb(s48.length)})`);
if (ffmpegPath) {
  const d22 = ffmpegDecode(m22, 'r22050');
  const dur22 = d22.wav.frames / d22.wav.sampleRate;
  ok(d22.clean && Math.abs(dur22 - 1.5) <= 0.1, `22050 Hz: decodes clean, duration ${dur22.toFixed(3)} s ≈ 1.5 s`);
  const d48 = ffmpegDecode(s48, 'r48000');
  const dur48 = d48.wav.frames / d48.wav.sampleRate;
  ok(d48.clean && Math.abs(dur48 - 1.0) <= 0.1, `48000 Hz: decodes clean, duration ${dur48.toFixed(3)} s ≈ 1.0 s`);
}

// ========================================================= 5. determinism ===
section('determinism');
{
  const a = encodeMp3(stereo3s, 44100, 2, { bitrate: 192 });
  const b = encodeMp3(stereo3s, 44100, 2, { bitrate: 192 });
  ok(a.length === b.length, `same input twice: same length (${a.length} bytes)`);
  let diff = -1;
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i]) {
      diff = i;
      break;
    }
  ok(diff < 0, 'same input twice: byte-identical output');
  ok(
    a.length !== results[320].length || !a.every((v, i) => v === results[320][i]),
    'different bitrates produce different output'
  );
}

// ======================================================== 6. validation =====
section('argument validation (all must throw with clear errors)');
function throws(fn, label) {
  try {
    fn();
    ok(false, label, 'no exception thrown');
  } catch (e) {
    ok(true, label, `threw: ${String(e.message).slice(0, 70)}`);
  }
}
throws(() => encodeMp3(stereo3s, 44101, 2), 'non-MPEG sample rate (44101) throws');
throws(() => encodeMp3(stereo3s, 44100, 2, { bitrate: 100 }), 'non-standard bitrate (100 kbps @ 44100) throws');
throws(() => encodeMp3(makeSine(1, 22050, 1), 22050, 1, { bitrate: 320 }), 'MPEG-1-only bitrate (320 @ 22050) throws');
throws(() => encodeMp3(stereo3s, 44100, 3), 'channels=3 throws');
throws(() => encodeMp3(stereo3s, 44100), 'missing channels throws');
throws(() => encodeMp3(new Int16Array(44101), 44100, 2), 'odd-length stereo PCM throws');
throws(() => encodeMp3(stereo3s, 44100, 2, { quality: 10 }), 'quality=10 throws');
throws(() => encodeMp3(stereo3s, 44100, 2, null), 'options=null throws');
throws(() => encodeMp3(new Float32Array(100), 44100, 1), 'Float32Array input throws');
{
  const def = encodeMp3(makeSine(1, 44100, 2), 44100, 2); // no options → default 192
  ok(
    def.length > 0 && Math.abs(def.length / ((192 * 1000 * 1) / 8) - 1) < 0.2,
    `default options encode at 192 kbps (${kb(def.length)})`
  );
  const arr = encodeMp3(Array.from(makeSine(0.5, 44100, 1)), 44100, 1, { bitrate: 128 });
  ok(arr.length > 0, 'plain Array input accepted');
}

// ============================================= 7. browser-global loading ====
section('browser <script>-tag loading simulation (global lamejs)');
{
  // Evaluate the vendored file the way a browser script tag would (no CommonJS
  // `module` in scope) → its UMD footer installs globalThis.lamejs. Then load a
  // FRESH instance of mp3Export.js and confirm it picks the global up.
  const vendorSrc = readFileSync(
    fileURLToPath(new URL('../../js/vendor/lame.min.js', import.meta.url)),
    'utf8'
  );
  new Function(vendorSrc)(); // sets globalThis.lamejs
  ok(
    typeof globalThis.lamejs === 'function' && typeof globalThis.lamejs.Mp3Encoder === 'function',
    'vendored file, run as plain script, installs global lamejs'
  );
  // Prove the fresh module instance actually uses the global (not the Node
  // read+eval fallback): wrap the global's Mp3Encoder with a call counter.
  const realEncoder = globalThis.lamejs.Mp3Encoder;
  let encoderCalls = 0;
  globalThis.lamejs = {
    Mp3Encoder: function (...args) {
      encoderCalls++;
      return new realEncoder(...args);
    },
  };
  const fresh = await import(`../../js/export/mp3Export.js?globaltest=${Date.now()}`);
  const g = fresh.encodeMp3(makeSine(0.5, 44100, 2), 44100, 2, { bitrate: 128 });
  ok(g.length > 0 && hasValidSync(g), `fresh module instance uses global lamejs (${kb(g.length)})`);
  ok(encoderCalls === 1, 'global lamejs was actually used (Mp3Encoder constructed via global)');
  delete globalThis.lamejs;
}

// =============================================================== summary ====
rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${'='.repeat(60)}\n${failed ? 'FAILED' : 'ALL PASSED'}: ${passed} passed, ${failed} failed`);
if (failed) {
  failures.forEach((f) => console.log(`  ! ${f}`));
  process.exit(1);
}
