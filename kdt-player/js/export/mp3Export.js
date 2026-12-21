// mp3Export.js — MP3 export for kdt-player: encodes interleaved Int16 PCM to
// MP3 via the vendored lamejs (js/vendor/lame.min.js, LAME compiled to JS).
//
// API:
//   import { encodeMp3 } from './export/mp3Export.js';
//   const mp3Bytes = encodeMp3(pcm, sampleRate, channels, { bitrate: 192 });
//
// Loading lamejs (environment-adaptive, resolved lazily on first encode):
//   - Browser: include the vendor build BEFORE the first encode, either as a
//     classic script  (<script src="js/vendor/lame.min.js"></script>)  or as a
//     side-effect ES-module import (import './vendor/lame.min.js').  Either
//     way the global `lamejs` becomes available and is picked up here.
//   - Node (>= 22.3): nothing to do — this module reads and evaluates the
//     vendored file next to it (../vendor/lame.min.js) on first use.
//   - Bundlers: the vendored file is UMD-wrapped (module.exports / global), so
//     `import lame from '../vendor/lame.min.js'` style setups also work; if
//     the bundler exposes it as a global this module finds it automatically.
//
// License: this wrapper is part of the GPL-3.0 kdt-player project; the vendored
// lamejs it loads is LGPL-3.0 (see js/vendor/lame.min.js header and
// js/export/mp3Export.README.md for compliance notes).

/** Sample rates the MP3 (MPEG-1/-2/-2.5 Layer III) standard defines that this
 *  encoder accepts. Encoding at anything else throws. */
const MPEG1_SAMPLE_RATES = [32000, 44100, 48000];
const MPEG2_SAMPLE_RATES = [8000, 11025, 16000, 22050, 24000]; // MPEG-2 / MPEG-2.5
const VALID_SAMPLE_RATES = new Set([...MPEG1_SAMPLE_RATES, ...MPEG2_SAMPLE_RATES]);

/** Legal CBR bitrates (kbps) per MPEG standard for Layer III. */
const MPEG1_BITRATES = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_BITRATES = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** MPEG-1 Layer III PCM block (granule) size lamejs encodes per call. */
const MP3_BLOCK_SIZE = 1152;

/** Detect Node without importing node: builtins (which would break browsers). */
const IS_NODE =
  typeof process === 'object' && process !== null &&
  typeof process.versions === 'object' && typeof process.versions.node === 'string';

let _lamejs = null; // cached lamejs namespace { Mp3Encoder, WavHeader }

/** Resolve the lamejs namespace exactly once, lazily (see file header). */
function getLamejs() {
  if (_lamejs) return _lamejs;

  // 1) Global installed by the vendored build (browser <script>, side-effect
  //    ESM import, or a bundler that exposes it as a global).
  const g = typeof globalThis !== 'undefined' ? globalThis.lamejs : undefined;
  if (g && typeof g.Mp3Encoder === 'function') {
    _lamejs = g;
    return _lamejs;
  }

  // 2) Node: read the vendored source and evaluate it synchronously. This is
  //    independent of how the repo's package.json classifies .js files, and of
  //    whether anything imported the vendor file first. `process.getBuiltinModule`
  //    (Node >= 22.3) lets us get `fs`/`url` without a static node: import,
  //    which would be unresolvable in a browser.
  if (IS_NODE && typeof process.getBuiltinModule === 'function') {
    const fs = process.getBuiltinModule('node:fs');
    const { fileURLToPath } = process.getBuiltinModule('node:url');
    const vendorUrl = new URL('../vendor/lame.min.js', import.meta.url);
    const src = fs.readFileSync(fileURLToPath(vendorUrl), 'utf8');
    // The vendored file evaluates to the `lamejs` namespace: its top level is
    // `function lamejs(){...} lamejs();` (plus our UMD footer, which sees no
    // CommonJS `module` inside this function scope and harmlessly installs
    // globalThis.lamejs). Evaluate inside a function scope, then return lamejs.
    const load = new Function(`${src}\n;return lamejs;`);
    const ns = load();
    if (ns && typeof ns.Mp3Encoder === 'function') {
      _lamejs = ns;
      return _lamejs;
    }
  }

  throw new Error(
    'mp3Export: lamejs could not be loaded. In the browser, load ' +
      'js/vendor/lame.min.js first (<script src="js/vendor/lame.min.js"></script> ' +
      'or import "./vendor/lame.min.js"). Under Node >= 22.3 it is loaded ' +
      'automatically from js/vendor/lame.min.js.'
  );
}

/**
 * Encode interleaved 16-bit PCM to MP3 (CBR).
 *
 * @param {Int16Array} pcmInt16 interleaved PCM (L,R,L,R... for stereo)
 * @param {number} sampleRate one of 44100/48000/32000/24000/22050/16000/11025/8000
 * @param {number} channels 1 (mono) or 2 (stereo)
 * @param {object} [options]
 * @param {number} [options.bitrate=192]  CBR bitrate in kbps (8–320, standard
 *   MPEG rates only; the legal set depends on the sample rate)
 * @param {number} [options.quality=2]    LAME algorithm quality 0 (best/slowest)
 *   … 9 (worst/fastest). NOTE: the vendored lamejs 1.2.1 build hardcodes
 *   quality=3 inside Mp3Encoder and offers no way to change it, so this option
 *   is validated but currently does not alter the output (3 is LAME's own
 *   default and already high quality). Kept for API compatibility with
 *   builds/bundles that do expose it.
 * @returns {Uint8Array} MP3 file bytes (no ID3 tag — raw MPEG frames)
 */
export function encodeMp3(pcmInt16, sampleRate, channels, options = {}) {
  // ---------- validate PCM ----------
  let pcm;
  if (pcmInt16 instanceof Int16Array) {
    pcm = pcmInt16;
  } else if (Array.isArray(pcmInt16)) {
    pcm = Int16Array.from(pcmInt16); // convenience: plain array of samples
  } else {
    throw new TypeError(
      `mp3Export: pcmInt16 must be an Int16Array of interleaved samples, ` +
        `got ${pcmInt16 === null ? 'null' : typeof pcmInt16}`
    );
  }

  // ---------- validate channels / rate / options ----------
  if (channels !== 1 && channels !== 2) {
    throw new Error(`mp3Export: channels must be 1 (mono) or 2 (stereo), got ${channels}`);
  }
  if (!Number.isInteger(sampleRate) || !VALID_SAMPLE_RATES.has(sampleRate)) {
    throw new Error(
      `mp3Export: sampleRate ${sampleRate} is not a standard MPEG audio rate. ` +
        `lamejs/MP3 supports: ${[...VALID_SAMPLE_RATES].sort((a, b) => a - b).join(', ')}`
    );
  }
  if (channels === 2 && pcm.length % 2 !== 0) {
    throw new Error(
      `mp3Export: interleaved stereo PCM length must be even, got ${pcm.length} samples`
    );
  }

  if (typeof options !== 'object' || options === null) {
    throw new TypeError('mp3Export: options must be an object');
  }
  const { bitrate = 192, quality = 2 } = options;
  const legalBitrates = MPEG1_SAMPLE_RATES.includes(sampleRate) ? MPEG1_BITRATES : MPEG2_BITRATES;
  if (!Number.isInteger(bitrate) || !legalBitrates.includes(bitrate)) {
    throw new Error(
      `mp3Export: bitrate ${bitrate} kbps is not a legal MPEG Layer III CBR rate ` +
        `at ${sampleRate} Hz. Valid: ${legalBitrates.join(', ')}`
    );
  }
  if (!Number.isInteger(quality) || quality < 0 || quality > 9) {
    throw new Error(`mp3Export: quality must be an integer 0-9 (0 = best), got ${quality}`);
  }

  // ---------- de-interleave (lamejs wants one Int16Array per channel) ----------
  const frames = Math.floor(pcm.length / channels); // samples per channel
  const left = new Int16Array(frames);
  const right = channels === 2 ? new Int16Array(frames) : null;
  for (let i = 0, j = 0; i < frames; i++, j += channels) {
    left[i] = pcm[j];
    if (right) right[i] = pcm[j + 1];
  }

  // ---------- encode in 1152-sample blocks, then flush ----------
  const lamejs = getLamejs();
  const encoder = new lamejs.Mp3Encoder(channels, sampleRate, bitrate);
  const parts = []; // Int8Array chunks
  for (let off = 0; off < frames; off += MP3_BLOCK_SIZE) {
    const end = Math.min(off + MP3_BLOCK_SIZE, frames);
    const l = left.subarray(off, end);
    const r = right ? right.subarray(off, end) : undefined;
    // lamejs quirk: mono takes a single channel argument; stereo takes both.
    const chunk = r ? encoder.encodeBuffer(l, r) : encoder.encodeBuffer(l);
    if (chunk && chunk.length > 0) parts.push(chunk);
  }
  const tail = encoder.flush(); // returns the final partially-filled frame(s)
  if (tail && tail.length > 0) parts.push(tail);

  // ---------- concatenate chunks into one Uint8Array ----------
  let total = 0;
  for (const p of parts) total += p.length;
  const mp3 = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    mp3.set(p, pos); // Int8 values (-128..127) map onto bytes 128..255 correctly
    pos += p.length;
  }
  return mp3;
}

export { VALID_SAMPLE_RATES as MP3_SAMPLE_RATES };
