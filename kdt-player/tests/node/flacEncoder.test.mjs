// flacEncoder.test.mjs — Node verification for js/export/flacEncoder.js.
// Usage: node tests/node/flacEncoder.test.mjs
//
// Every encoder output is verified against the reference FLAC toolchain:
//   - `flac -t`        : full stream integrity (CRC-8/CRC-16, frame structure,
//                        MD5 signature vs. decoded audio)
//   - `flac -d` (raw)  : decode + byte-exact comparison with the input PCM
//   - `metaflac --list`: STREAMINFO fields incl. the MD5 signature, which is
//                        additionally compared with node:crypto's MD5
//   - ffmpeg           : second, fully independent decoder, byte-compare
//
// The flac CLI is located via $FLAC_BIN, ~/flac-local/bin/flac (the reference
// Debian build extracted locally — see the test header of the report; the
// sandbox image has no system flac and no root), or PATH.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { encodeFlac } from '../../js/export/flacEncoder.js';

// ---------------------------------------------------------------- harness ---
let passed = 0, failed = 0;
const failures = [];
function ok(cond, label, detail = '') {
  if (cond) { passed++; console.log(`  PASS  ${label}`); }
  else { failed++; failures.push(`${label}${detail ? ' — ' + detail : ''}`); console.log(`  FAIL  ${label}${detail ? ' — ' + detail : ''}`); }

}
function section(name) { console.log(`\n== ${name} ==`); }

// ------------------------------------------------------------ tool lookup ---
function findTool(name) {
  const candidates = [
    process.env[`${name.toUpperCase()}_BIN`],
    join(homedir(), 'flac-local', 'bin', name),
    '/home/z/my-project/ref-tools/flac-local/bin/' + name,   // sandbox-persistent build
    `/usr/bin/${name}`, `/usr/local/bin/${name}`, name,
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { stdio: 'pipe' });
      if (r.status === 0) return c;
    } catch { /* try next */ }
  }
  return null;
}
const FLAC = findTool('flac');
const METAFLAC = findTool('metaflac');
const FFMPEG = (() => { try { return spawnSync('ffmpeg', ['-version'], { stdio: 'pipe' }).status === 0 ? 'ffmpeg' : null; } catch { return null; } })();

function run(cmd, args) {
  return spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 28 });
}

const TMP = mkdtempSync(join(tmpdir(), 'kdt-flac-'));
function tmp(name) { return join(TMP, name); }

// ------------------------------------------------------------- pcm helpers ---
// Serialize interleaved Int16 samples exactly as FLAC sees the "raw" audio:
// little-endian two's complement, bitsPerSample bits per sample.
function pcmBytes(pcm, bps = 16) {
  if (bps === 16) {
    return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  }
  const out = Buffer.alloc(pcm.length * (bps >> 3));
  if (bps === 8) {
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] & 0xff;
  } else { // 24
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i];
      out[i * 3] = v & 0xff;
      out[i * 3 + 1] = (v >> 8) & 0xff;
      out[i * 3 + 2] = (v >> 16) & 0xff;
    }
  }
  return out;
}

function sinePCM(numSamples, channels, rate, freq, amp = 32000, phase = 0) {
  const pcm = new Int16Array(numSamples * channels);
  for (let i = 0; i < numSamples; i++) {
    const v = Math.max(-32768, Math.min(32767, Math.round(amp * Math.sin(2 * Math.PI * freq * i / rate + phase))));
    for (let c = 0; c < channels; c++) pcm[i * channels + c] = v;
  }
  return pcm;
}

function sineStereoPCM(numSamples, rate, freq, ampL, ampR, phaseR) {
  const pcm = new Int16Array(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    pcm[i * 2] = Math.max(-32768, Math.min(32767, Math.round(ampL * Math.sin(2 * Math.PI * freq * i / rate))));
    pcm[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(ampR * Math.sin(2 * Math.PI * freq * i / rate + phaseR))));
  }
  return pcm;
}

function noisePCM(numSamples, channels, seed) {
  let s = seed | 0;
  const rand = () => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return s / 0x3fffffff - 1; };
  const pcm = new Int16Array(numSamples * channels);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(rand() * 32000);
  return pcm;
}

// Deterministic 10 s "music-like" test signal: tonal + noisy + silent parts,
// partially correlated stereo.
function mixedPCM() {
  const rate = 44100, n = rate * 10;
  const pcm = new Int16Array(n * 2);
  let s = 42;
  const rand = () => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return s / 0x3fffffff - 1; };
  for (let i = 0; i < n; i++) {
    const t = i / rate, p = (i / rate) % 4;
    let l, r;
    if (p < 1) { // near-identical tonal (mid/side should win)
      l = 24000 * Math.sin(2 * Math.PI * 440 * t);
      r = 24000 * Math.sin(2 * Math.PI * 440 * t + 0.02);
    } else if (p < 2) { // tonal + hiss, partially correlated
      l = 26000 * Math.sin(2 * Math.PI * 220 * t) + 5000 * rand();
      r = 0.8 * 26000 * Math.sin(2 * Math.PI * 220 * t) + 5000 * rand();
    } else if (p < 3) { // uncorrelated noise (independent should win)
      l = 30000 * rand();
      r = 30000 * rand();
    } else { // near silence with occasional clicks
      l = (i % 997 === 0) ? 20000 : (rand() * 40);
      r = (i % 991 === 0) ? -20000 : (rand() * 40);
    }
    pcm[i * 2] = Math.max(-32768, Math.min(32767, Math.round(l)));
    pcm[i * 2 + 1] = Math.max(-32768, Math.min(32767, Math.round(r)));
  }
  return pcm;
}

function readWav(path) {
  const b = readFileSync(path);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${path}: not a RIFF/WAVE file`);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = {
        format: b.readUInt16LE(off + 8), channels: b.readUInt16LE(off + 10),
        rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      data = b.subarray(off + 8, off + 8 + size);
      break;
    }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw new Error(`${path}: missing fmt/data chunk`);
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`${path}: expected 16-bit PCM, got fmt=${fmt.format} bits=${fmt.bits}`);
  const pcm = new Int16Array(data.length >> 1);
  for (let i = 0; i < pcm.length; i++) pcm[i] = data.readInt16LE(i * 2);
  return { rate: fmt.rate, channels: fmt.channels, pcm };
}

// --------------------------------------------------------- verification ------
// Encodes + runs the full external verification battery. Returns the flac bytes.
function verify(label, pcm, rate, channels, opts = {}) {
  const bps = opts.bitsPerSample ?? 16;
  const expected = pcmBytes(pcm, bps);
  const encOpts = { ...opts };

  const f1 = encodeFlac(pcm, rate, channels, encOpts);
  const f2 = encodeFlac(pcm, rate, channels, encOpts);
  ok(f1 instanceof Uint8Array && f1.length > 42, `${label}: returns Uint8Array (${f1.length} B)`);
  ok(Buffer.compare(Buffer.from(f1), Buffer.from(f2)) === 0, `${label}: deterministic (two runs byte-identical)`);
  ok(f1[0] === 0x66 && f1[1] === 0x4c && f1[2] === 0x61 && f1[3] === 0x43, `${label}: "fLaC" magic`);
  ok(f1[4] === 0x00 || f1[4] === 0x80, `${label}: first metadata block is STREAMINFO`);

  const file = tmp(`${label.replace(/[^a-z0-9._-]+/gi, '_')}.flac`);
  writeFileSync(file, f1);

  if (FLAC) {
    const t = run(FLAC, ['-t', '--totally-silent', file]);
    ok(t.status === 0, `${label}: flac -t passes`, t.stderr.toString().slice(0, 200));

    const raw = tmp('out.raw');
    const d = run(FLAC, ['-d', '-s', '-f', '--totally-silent', '--force-raw-format',
      '--endian=little', '--sign=signed', file, '-o', raw]);
    ok(d.status === 0, `${label}: flac -d (raw) succeeds`, d.stderr.toString().slice(0, 200));
    if (d.status === 0) {
      const got = readFileSync(raw);
      ok(got.length === expected.length && got.equals(expected),
        `${label}: flac-decoded PCM byte-identical (${got.length} vs ${expected.length} bytes)`);
    }
  } else {
    console.log('  (flac CLI not found — skipping flac -t / flac -d checks)');
  }

  if (METAFLAC) {
    const ml = run(METAFLAC, ['--list', file]);
    if (ml.status === 0) {
      const txt = ml.stdout.toString();
      const md5 = (txt.match(/MD5 signature:\s*([0-9a-fA-F]{32})/) || [])[1];
      const wantMd5 = createHash('md5').update(expected).digest('hex');
      ok(md5 === wantMd5, `${label}: STREAMINFO MD5 matches crypto MD5 of PCM`, `streaminfo=${md5} crypto=${wantMd5}`);
      const num = (re) => Number((txt.match(re) || [])[1]);
      ok(num(/sample_rate:\s*(\d+)/) === rate, `${label}: streaminfo sample_rate`);
      ok(num(/channels:\s*(\d+)/) === channels, `${label}: streaminfo channels`);
      ok(num(/bits-per-sample:\s*(\d+)/) === bps, `${label}: streaminfo bits-per-sample`);
      const total = pcm.length / channels;
      ok(num(/total samples:\s*(\d+)/) === total || total === 0, `${label}: streaminfo total samples`);
      const minBS = num(/minimum blocksize:\s*(\d+)/), maxBS = num(/maximum blocksize:\s*(\d+)/);
      ok(minBS === 4096 && maxBS === 4096, `${label}: streaminfo min/max blocksize = 4096 (fixed blocksize, libFLAC convention)`, `got ${minBS}/${maxBS}`);
    } else {
      ok(false, `${label}: metaflac --list failed`, ml.stderr.toString().slice(0, 200));
    }
  }

  if (FFMPEG) {
    const fmt = bps === 8 ? 's8' : bps === 24 ? 's24le' : 's16le';
    const raw2 = tmp('out_ff.raw');
    const d2 = run(FFMPEG, ['-y', '-loglevel', 'error', '-i', file, '-f', fmt, raw2]);
    ok(d2.status === 0, `${label}: ffmpeg decode succeeds`, d2.stderr.toString().slice(0, 200));
    if (d2.status === 0) {
      const got = readFileSync(raw2);
      ok(got.length === expected.length && got.equals(expected),
        `${label}: ffmpeg-decoded PCM byte-identical`);
    }
  }

  return f1;
}

function expectThrow(label, fn, re) {
  let threw = null;
  try { fn(); } catch (e) { threw = e; }
  ok(threw !== null && (!re || re.test(threw.message)), `${label}: throws`, threw ? threw.message : 'no error thrown');
}

// ===========================================================================
section('tool availability');
console.log(`  flac CLI     : ${FLAC ?? 'NOT FOUND'}`);
console.log(`  metaflac     : ${METAFLAC ?? 'NOT FOUND'}`);
console.log(`  ffmpeg       : ${FFMPEG ?? 'NOT FOUND'}`);
ok(!!FLAC, 'reference flac CLI available for verification');

// ===========================================================================
section('MD5 known-answer (pure-JS MD5 inside STREAMINFO, via metaflac)');
if (METAFLAC) {
  // MD5("a") / MD5("abc") / MD5("") — samples serialized as 8-bit LE == ASCII
  const cases = [
    ['a', [97], '0cc175b9c0f1b6a831c399e269772661'],
    ['abc', [97, 98, 99], '900150983cd24fb0d6963f7d28e17f72'],
    ['empty', [], 'd41d8cd98f00b204e9800998ecf8427e'],
  ];
  for (const [name, vals, want] of cases) {
    const f = encodeFlac(new Int16Array(vals), 8000, 1, { bitsPerSample: 8, padding: 0 });
    const file = tmp(`md5_${name}.flac`);
    writeFileSync(file, f);
    const ml = run(METAFLAC, ['--list', file]);
    const md5 = (ml.stdout.toString().match(/MD5 signature:\s*([0-9a-fA-F]{32})/) || [])[1];
    ok(md5 === want, `MD5("${name}") == ${want}`, `got ${md5}`);
  }
}

// ===========================================================================
section('basic signals');
{
  const sil = new Int16Array(10000 * 2); // zeros
  verify('silence_10000_stereo', sil, 44100, 2);

  const dc = new Int16Array(10000 * 2).fill(-1234);
  verify('dc_-1234_stereo', dc, 44100, 2);

  const sine = sineStereoPCM(3 * 44100, 44100, 440, 32767, 32767, 0); // full-scale, L==R
  verify('sine440_fullscale_3s_stereo', sine, 44100, 2);

  const monoNoise = noisePCM(44100, 1, 12345);
  verify('mono_noise_1s', monoNoise, 44100, 1);

  const stereoNoise = noisePCM(44100, 2, 6789);
  verify('stereo_uncorrelated_noise_1s', stereoNoise, 44100, 2);
}

// ===========================================================================
section('odd lengths / tiny files');
{
  for (const n of [4097, 5000, 8193]) {
    verify(`sine_${n}_stereo`, sinePCM(n, 2, 44100, 440), 44100, 2);
  }
  verify('one_sample_stereo', new Int16Array([-12345, 24601]), 44100, 2);
  verify('one_sample_mono', new Int16Array([-32768]), 44100, 1);
  verify('zero_sample_stereo', new Int16Array(0), 44100, 2);
  verify('five_sample_stereo', sinePCM(5, 2, 44100, 440), 44100, 2);
}

// ===========================================================================
section('sample rates (frame-header rate codes)');
{
  for (const rate of [8000, 22050, 48000, 44101 /* no dedicated code -> STREAMINFO */]) {
    verify(`sine_4410_${rate}Hz_stereo`, sinePCM(4410, 2, rate, 440), rate, 2);
  }
}

// ===========================================================================
section('bits-per-sample 8 and 24');
{
  const p8 = new Int16Array(20000 * 2);
  let s = 7;
  const rand = () => { s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff; return s / 0x3fffffff - 1; };
  for (let i = 0; i < p8.length; i++) p8[i] = Math.round(rand() * 127);
  verify('noise_8bit_stereo', p8, 44100, 2, { bitsPerSample: 8 });

  verify('sine_24bit_stereo', sineStereoPCM(20000, 44100, 440, 30000, 29000, 0.3), 44100, 2, { bitsPerSample: 24 });
}

// ===========================================================================
section('>2 channels (independent subframes)');
{
  const n = 9000, ch = 3;
  const pcm = new Int16Array(n * ch);
  for (let i = 0; i < n; i++) {
    pcm[i * ch] = Math.round(20000 * Math.sin(2 * Math.PI * 440 * i / 44100));
    pcm[i * ch + 1] = Math.round(20000 * Math.sin(2 * Math.PI * 554 * i / 44100));
    pcm[i * ch + 2] = Math.round(20000 * Math.sin(2 * Math.PI * 659 * i / 44100));
  }
  verify('tri_channel_9000', pcm, 44100, 3);
}

// ===========================================================================
section('golden reference files (UFO.wav, C.wav, Z4.wav)');
const GOLDEN_DIR = process.env.KDT_GOLD_DIR
  ? resolve(process.env.KDT_GOLD_DIR)
  : resolve(dirname(fileURLToPath(import.meta.url)), '../harness/golden');
const GOLDEN = ['UFO.wav', 'C.wav', 'Z4.wav'];
for (const g of GOLDEN) {
  const path = join(GOLDEN_DIR, g);
  let wav;
  try { wav = readWav(path); } catch (e) { ok(false, `read ${g}`, e.message); continue; }
  console.log(`  ${g}: ${wav.rate} Hz, ${wav.channels} ch, ${wav.pcm.length / wav.channels} samples`);
  verify(`golden_${g.replace('.wav', '')}`, wav.pcm, wav.rate, wav.channels, { compression: 5, padding: 0 });
}

// ===========================================================================
section('compression levels 0-8 on C.wav (validity, size, monotonicity)');
{
  const wav = readWav(join(GOLDEN_DIR, 'C.wav'));
  const wavFile = tmp('C.wav');
  writeFileSync(wavFile, readFileSync(join(GOLDEN_DIR, 'C.wav')));

  const sizes = [];
  for (let lvl = 0; lvl <= 8; lvl++) {
    const f = verify(`C_level${lvl}`, wav.pcm, wav.rate, wav.channels, { compression: lvl, padding: 0 });
    sizes.push(f.length);
  }
  console.log('  size by level:', sizes.join(', '));
  // Compression levels are EFFORT levels, not size guarantees (libFLAC itself is
  // not strictly monotonic on all inputs). Allow ≤0.5% regressions between adjacent
  // levels; require a clear overall win and that the best level is among the high ones.
  let nearMono = true;
  for (let i = 1; i < sizes.length; i++)
    if (sizes[i] > sizes[i - 1] * 1.005) nearMono = false;
  ok(nearMono, 'sizes near-monotonic (adjacent regressions ≤ 0.5%) from level 0 to 8');
  ok(sizes[8] <= sizes[0] * 0.95, 'level 8 at least 5% smaller than level 0');
  const best = Math.min(...sizes);
  ok(sizes.indexOf(best) >= 5, 'best size comes from a high-effort level (≥5)');

  if (FLAC) {
    console.log('  level |   ours | flac CLI (--no-padding) | ratio | flac CLI (default padding)');
    let flac5 = 0;
    for (let lvl = 0; lvl <= 8; lvl++) {
      const out = tmp(`ref${lvl}.flac`);
      run(FLAC, [`-${lvl}`, '--no-padding', '-s', '-f', wavFile, '-o', out]);
      const refSize = statSync(out).size;
      if (lvl === 5) flac5 = refSize;
      const outDflt = tmp(`refd${lvl}.flac`);
      run(FLAC, [`-${lvl}`, '-s', '-f', wavFile, '-o', outDflt]);
      const refDflt = statSync(outDflt).size;
      console.log(`     ${lvl}  | ${String(sizes[lvl]).padStart(6)} | ${String(refSize).padStart(9)} | ${(sizes[lvl] / refSize).toFixed(3)} | ${String(refDflt).padStart(9)}`);
    }
    console.log(`  ours@5 = ${sizes[5]} B, flac -5 (--no-padding) = ${flac5} B -> ratio ${(sizes[5] / flac5).toFixed(3)}`);
    ok(sizes[5] <= flac5 * 2, `level-5 output within 2x of flac -5 (ratio ${(sizes[5] / flac5).toFixed(3)})`);
  }
}

// ===========================================================================
section('stereo decorrelation heuristic vs forced modes (C.wav, level 5)');
{
  const wav = readWav(join(GOLDEN_DIR, 'C.wav'));
  const sizes = {};
  for (const mode of ['indep', 'ls', 'rs', 'ms']) {
    const f = encodeFlac(wav.pcm, wav.rate, wav.channels, { compression: 5, padding: 0, _forceMode: mode });
    sizes[mode] = f.length;
    const file = tmp(`mode_${mode}.flac`);
    writeFileSync(file, f);
    if (FLAC) {
      const t = run(FLAC, ['-t', '--totally-silent', file]);
      ok(t.status === 0, `forced mode ${mode}: flac -t passes`);
    }
  }
  const auto = encodeFlac(wav.pcm, wav.rate, wav.channels, { compression: 5, padding: 0 }).length;
  const best = Math.min(sizes.indep, sizes.ls, sizes.rs, sizes.ms);
  console.log(`  forced: indep=${sizes.indep} ls=${sizes.ls} rs=${sizes.rs} ms=${sizes.ms}; auto=${auto}`);
  ok(auto <= best * 1.02 + 64, 'auto stereo choice within 2% + 64 B of best forced mode');
}

// ===========================================================================
section('performance (10 s stereo 44.1 kHz)');
{
  const pcm = mixedPCM();
  for (const lvl of [5, 8]) {
    encodeFlac(pcm, 44100, 2, { compression: lvl }); // warm-up / JIT
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const out = encodeFlac(pcm, 44100, 2, { compression: lvl });
      const dt = performance.now() - t0;
      if (dt < best) best = dt;
      if (i === 0) console.log(`  level ${lvl}: ${out.length} B for 10 s stereo (raw ${(pcm.length * 2 / 1e6).toFixed(2)} MB)`);
    }
    console.log(`  level ${lvl}: best of 3 = ${best.toFixed(1)} ms`);
    if (lvl === 5) ok(best < 1000, `level 5 encodes 10 s stereo in < 1000 ms (${best.toFixed(1)} ms)`);
  }
}

// ===========================================================================
section('randomized stress (seeded, mixed shapes vs flac CLI)');
{
  let seed = 0xC0FFEE;
  const rand = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const lengths = [0, 1, 2, 3, 4, 5, 15, 16, 17, 191, 192, 193, 255, 256, 257, 575, 576, 577,
    4095, 4096, 4097, 4098, 8191, 8192, 8193, 12288, 12289, 16384, 20000];
  let bad = 0;
  for (let t = 0; t < 40; t++) {
    const n = t < lengths.length ? lengths[t] : Math.floor(rand() * 12000);
    const channels = 1 + Math.floor(rand() * 3);
    const bps = [8, 16, 16, 16, 24][Math.floor(rand() * 5)];
    const rate = [8000, 22050, 32000, 44100, 44101, 48000, 96000, 655350, 1][Math.floor(rand() * 9)];
    const kind = Math.floor(rand() * 4); // 0 silence, 1 tone, 2 noise, 3 mix
    const lim = bps === 8 ? 127 : 32000;
    const pcm = new Int16Array(n * channels);
    for (let i = 0; i < pcm.length; i++) {
      if (kind === 0) pcm[i] = 0;
      else if (kind === 1) pcm[i] = Math.round(lim * 0.8 * Math.sin(2 * Math.PI * (200 + (i % 700)) * (i / channels) / 44100));
      else if (kind === 2) pcm[i] = Math.round((rand() * 2 - 1) * lim);
      else pcm[i] = Math.round((rand() * 2 - 1) * lim * 0.02) + Math.round(lim * 0.5 * Math.sin(2 * Math.PI * 440 * (i / channels) / 44100));
    }
    const label = `stress_${t}_n${n}_ch${channels}_bps${bps}_${rate}Hz_kind${kind}`;
    try {
      const f = encodeFlac(pcm, rate, channels, { bitsPerSample: bps, padding: 0, compression: t % 9 });
      const file = tmp(`stress.flac`);
      writeFileSync(file, f);
      if (FLAC) {
        const tt = run(FLAC, ['-t', '--totally-silent', file]);
        if (tt.status !== 0) { bad++; console.log(`  FAIL  ${label}: flac -t`); continue; }
        const raw = tmp('stress.raw');
        const dd = run(FLAC, ['-d', '-s', '-f', '--totally-silent', '--force-raw-format',
          '--endian=little', '--sign=signed', file, '-o', raw]);
        const expected = pcmBytes(pcm, bps);
        const got = dd.status === 0 ? readFileSync(raw) : Buffer.alloc(0);
        if (dd.status !== 0 || got.length !== expected.length || !got.equals(expected)) {
          bad++; console.log(`  FAIL  ${label}: decode mismatch`); continue;
        }
      }
      if (t % 8 === 0) console.log(`  PASS  ${label} -> ${f.length} B`);
    } catch (e) {
      bad++; console.log(`  FAIL  ${label}: threw ${e.message}`);
    }
  }
  ok(bad === 0, '40 randomized stress cases round-trip through flac CLI');
}

// ===========================================================================
section('argument validation');
{
  expectThrow('not an Int16Array', () => encodeFlac([1, 2, 3], 44100, 2), /Int16Array/);
  expectThrow('bad sampleRate (0)', () => encodeFlac(new Int16Array(2), 0, 1), /sampleRate/);
  expectThrow('bad sampleRate (too high)', () => encodeFlac(new Int16Array(2), 700000, 1), /sampleRate/);
  expectThrow('bad channels (0)', () => encodeFlac(new Int16Array(2), 44100, 0), /channels/);
  expectThrow('bad channels (9)', () => encodeFlac(new Int16Array(18), 44100, 9), /channels/);
  expectThrow('length not multiple of channels', () => encodeFlac(new Int16Array(3), 44100, 2), /multiple/);
  expectThrow('bad bitsPerSample', () => encodeFlac(new Int16Array(2), 44100, 1, { bitsPerSample: 12 }), /bitsPerSample/);
  expectThrow('8-bit sample out of range', () => encodeFlac(new Int16Array([1000, 1000]), 44100, 1, { bitsPerSample: 8 }), /fit in 8 bits/);
  expectThrow('bad compression type', () => encodeFlac(new Int16Array(2), 44100, 1, { compression: 'x' }), /compression/);
  ok(encodeFlac(new Int16Array(200), 44100, 1, { compression: 9 }).length > 0, 'compression 9 clamps to 8');
  ok(encodeFlac(new Int16Array(200), 44100, 1, { compression: -1 }).length > 0, 'compression -1 clamps to 0');
}

// ===========================================================================
rmSync(TMP, { recursive: true, force: true });
console.log('\n============================================================');
if (failed === 0) console.log(`ALL PASSED: ${passed} passed, 0 failed`);
else {
  console.log(`FAILURES: ${passed} passed, ${failed} failed`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exitCode = 1;
}
