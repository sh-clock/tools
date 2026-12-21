// flacEncoder.js — FLAC (Free Lossless Audio Codec) export for kdt-player:
// encodes interleaved Int16 PCM to a native, lossless .flac file.
//
// Pure ES module, no dependencies, browser + Node compatible.
//
// API:
//   import { encodeFlac } from './export/flacEncoder.js';
//   const flacBytes = encodeFlac(pcmInt16, sampleRate, channels, options);
//     pcmInt16 : Int16Array, interleaved (L,R,L,R,...), values must fit the
//                requested bitsPerSample (always true for 16/24; for 8-bit the
//                values must be in [-128, 127]).
//     sampleRate : Hz, 1..655350 (streamable-subset limit)
//     channels   : 1..8 (stereo decorrelation is used for 2 channels)
//     options    : {
//       compression   : 0..8, default 5 (higher = smaller, slower)
//       bitsPerSample : 8 | 16 | 24, default 16
//       padding       : bytes of PADDING metadata block, default 4096 (0 = none)
//     }
//   Returns a Uint8Array with a complete .flac file (magic + STREAMINFO
//   [+ PADDING] + frames). Bit-exact deterministic for identical input.
//
// Format produced (FLAC "streamable subset"):
//   - "fLaC" magic, STREAMINFO first, optional PADDING block, then frames.
//   - Fixed-blocksize stream (4096-sample blocks, UTF-8 coded frame numbers);
//     the final frame may be shorter (explicit blocksize in its header).
//     STREAMINFO min=max blocksize is always 4096 — this matches libFLAC,
//     which does not lower the minimum for a short trailing frame.
//   - STREAMINFO carries an MD5 of the raw interleaved PCM (little-endian,
//     two's complement, in the stream's bits-per-sample), verified by decoders.
//   - Subframes: CONSTANT, VERBATIM, or FIXED predictor (orders 0..4) with
//     Rice-partitioned residuals (4-bit Rice parameter 0..14, 15 = escape to
//     unencoded values, partition orders up to 8).
//   - Stereo decorrelation: INDEPENDENT / LEFT+SIDE / RIGHT+SIDE / MID+SIDE,
//     chosen per block by an order-2 residual cost estimate (levels >= 5).
//     Side channels are coded with bps+1 bits per sample, as the spec requires.
//   - CRC-8 (poly 0x07) over each frame header, CRC-16 (poly 0x8005) over each
//     complete frame.
//
// Compression levels map to search effort (all levels produce valid FLAC and
// the search space grows monotonically, so size is monotonically non-increasing):
//   0: fixed orders <=2, single Rice partition, heuristic k
//   1: orders <=2, partitions <=4, k +/-1
//   2: orders <=2, partitions <=8, k +/-1
//   3: orders <=4, partitions <=16, k +/-1
//   4: orders <=4, partitions <=64, k +/-1, top-2 candidates exact-scored
//   5: like 4 (partitions <=64) + stereo decorrelation search
//   6: partitions <=128, k +/-2
//   7: partitions <=256, k +/-2, top-3 exact-scored
//   8: partitions <=256, k +/-3, top-3 exact-scored
//
// Verified against the reference flac CLI 1.5.0 (decode + `flac -t` +
// metaflac MD5) — see tests/node/flacEncoder.test.mjs.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const BLOCK_SIZE = 4096;          // fixed block size of the stream
const MAX_PARTITION_ORDER = 8;    // per-level cap; subset-safe (<= 8)
const P2 = new Float64Array(15);  // P2[k] = 2^k
for (let i = 0; i < 15; i++) P2[i] = 1 << i;

// Frame-header sample-rate codes (0b0000 = "get from STREAMINFO" is used for
// rates without a dedicated code).
const SR_CODES = {
  88200: 1, 176400: 2, 192000: 3, 8000: 4, 16000: 5, 22050: 6, 24000: 7,
  32000: 8, 44100: 9, 48000: 10, 96000: 11,
};

// Per-level encoder effort. Fields:
//   maxOrder: highest FIXED predictor order tried
//   maxP    : highest Rice partition order tried
//   kSpan   : Rice parameter search radius around the heuristic (k0 +/- kSpan)
//   stereo  : try stereo decorrelation modes
//   topN    : how many (order, partition) candidates get exact cost scoring
const LEVELS = [
  /* 0 */ { maxOrder: 2, maxP: 0, kSpan: 0, stereo: false, topN: 1 },
  /* 1 */ { maxOrder: 2, maxP: 2, kSpan: 1, stereo: false, topN: 1 },
  /* 2 */ { maxOrder: 2, maxP: 3, kSpan: 1, stereo: false, topN: 1 },
  /* 3 */ { maxOrder: 4, maxP: 4, kSpan: 1, stereo: false, topN: 1 },
  /* 4 */ { maxOrder: 4, maxP: 6, kSpan: 1, stereo: false, topN: 2 },
  /* 5 */ { maxOrder: 4, maxP: 6, kSpan: 1, stereo: true, topN: 2 },
  /* 6 */ { maxOrder: 4, maxP: 7, kSpan: 2, stereo: true, topN: 2 },
  /* 7 */ { maxOrder: 4, maxP: 8, kSpan: 2, stereo: true, topN: 3 },
  /* 8 */ { maxOrder: 4, maxP: 8, kSpan: 3, stereo: true, topN: 3 },
];

// Internal/testing hook: force a stereo channel mode per block.
const MODE_IDS = { indep: 0, independent: 0, ls: 1, left_side: 1, rs: 2, right_side: 2, ms: 3, mid_side: 3 };

// ---------------------------------------------------------------------------
// CRC-8 (frame header) and CRC-16 (frame) — MSB-first, init 0, no reflection.
// Polynomials per FLAC spec: 0x07 (CRC-8), 0x8005 (CRC-16).
// ---------------------------------------------------------------------------

const CRC8_TABLE = new Uint8Array(256);
const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  CRC8_TABLE[i] = c;
  c = i << 8;
  for (let j = 0; j < 8; j++) c = (c & 0x8000) ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff;
  CRC16_TABLE[i] = c;
}

function crc8(buf, from, to) {
  let c = 0;
  for (let i = from; i < to; i++) c = CRC8_TABLE[c ^ buf[i]];
  return c;
}

function crc16(buf, from, to) {
  let c = 0;
  for (let i = from; i < to; i++) c = ((c << 8) & 0xffff) ^ CRC16_TABLE[((c >>> 8) ^ buf[i]) & 0xff];
  return c;
}

// ---------------------------------------------------------------------------
// BitWriter — big-endian (MSB first) bit packing, as FLAC requires.
// writeBits() accepts n <= 25 bits (value must already be masked).
// Invariant: the pending bits are the low `nbits` bits of `acc`; higher bits
// of `acc` may hold garbage from already-emitted bytes (harmless — extraction
// only ever reads bits [nbits, nbits+8) via unsigned shifts).
// ---------------------------------------------------------------------------

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(Math.max(64, capacity | 0));
    this.len = 0;
    this.acc = 0;
    this.nbits = 0;
  }

  ensure(nBytes) {
    const need = this.len + nBytes;
    if (need > this.buf.length) {
      let cap = this.buf.length * 2;
      while (cap < need) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
  }

  writeBits(v, n) {
    const acc = (this.acc << n) | v;
    let nb = this.nbits + n;
    let len = this.len;
    const buf = this.buf;
    while (nb >= 8) {
      nb -= 8;
      buf[len++] = (acc >>> nb) & 0xff;
    }
    this.acc = acc;
    this.nbits = nb;
    this.len = len;
  }

  padToByte() {
    if (this.nbits > 0) this.writeBits(0, 8 - this.nbits);
  }
}

// FLAC "UTF-8-like" coded number (used for frame numbers).
function writeUtf8Num(bw, v) {
  if (v < 0x80) {
    bw.writeBits(v, 8);
  } else if (v < 0x800) {
    bw.writeBits(0xc0 | (v >> 6), 8);
    bw.writeBits(0x80 | (v & 0x3f), 8);
  } else if (v < 0x10000) {
    bw.writeBits(0xe0 | (v >> 12), 8);
    bw.writeBits(0x80 | ((v >> 6) & 0x3f), 8);
    bw.writeBits(0x80 | (v & 0x3f), 8);
  } else if (v < 0x200000) {
    bw.writeBits(0xf0 | (v >> 18), 8);
    bw.writeBits(0x80 | ((v >> 12) & 0x3f), 8);
    bw.writeBits(0x80 | ((v >> 6) & 0x3f), 8);
    bw.writeBits(0x80 | (v & 0x3f), 8);
  } else if (v < 0x4000000) {
    bw.writeBits(0xf8 | (v >> 24), 8);
    bw.writeBits(0x80 | ((v >> 18) & 0x3f), 8);
    bw.writeBits(0x80 | ((v >> 12) & 0x3f), 8);
    bw.writeBits(0x80 | ((v >> 6) & 0x3f), 8);
    bw.writeBits(0x80 | (v & 0x3f), 8);
  } else {
    bw.writeBits(0xfc | (v >> 30), 8);
    bw.writeBits(0x80 | ((v >> 24) & 0x3f), 8);
    bw.writeBits(0x80 | ((v >> 18) & 0x3f), 8);
    bw.writeBits(0x80 | ((v >> 12) & 0x3f), 8);
    bw.writeBits(0x80 | ((v >> 6) & 0x3f), 8);
    bw.writeBits(0x80 | (v & 0x3f), 8);
  }
}

// Frame-header blocksize code for a block that is not BLOCK_SIZE samples.
// Returns 6 (8-bit explicit), 7 (16-bit explicit) or a direct code.
function blockCodeFor(n) {
  switch (n) {
    case 192: return 1;
    case 576: return 2;
    case 1152: return 3;
    case 2304: return 4;
    case 4608: return 5;
    case 256: return 8;
    case 512: return 9;
    case 1024: return 10;
    case 2048: return 11;
    case 8192: return 13;
    case 16384: return 14;
    case 32768: return 15;
  }
  return n <= 256 ? 6 : 7; // explicit (blocksize - 1) in 8 or 16 bits
}

// ---------------------------------------------------------------------------
// MD5 (RFC 1321) over the unencoded PCM, serialized per the FLAC spec:
// interleaved samples, little-endian two's complement, bps bits per sample.
// Only byte-multiple bps (8/16/24) is supported (matches the encoder's bps).
// ---------------------------------------------------------------------------

const MD5_K = new Int32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a,
  0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340,
  0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8,
  0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
  0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92,
  0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);
const MD5_S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

function md5Pcm(pcm, bps) {
  const n = pcm.length;
  const bytesPerSample = bps >> 3;
  const byteLen = n * bytesPerSample;
  const nBlocks = ((byteLen + 8) >> 6) + 1;
  const words = new Int32Array(nBlocks * 16); // zero-initialized

  // Serialize samples as bps-bit little-endian two's complement directly into
  // 32-bit little-endian words (platform independent).
  if (bps === 16) {
    for (let i = 0, w = 0; i + 1 < n; i += 2, w++) {
      words[w] = (pcm[i] & 0xffff) | (pcm[i + 1] << 16);
    }
    if (n & 1) words[n >> 1] = pcm[n - 1] & 0xffff;
  } else if (bps === 8) {
    for (let i = 0, w = 0; i + 3 < n; i += 4, w++) {
      words[w] = (pcm[i] & 0xff) | ((pcm[i + 1] & 0xff) << 8) |
        ((pcm[i + 2] & 0xff) << 16) | ((pcm[i + 3] & 0xff) << 24);
    }
    const rem = n & 3;
    if (rem) {
      const w = (n - rem) >> 2;
      let v = 0;
      for (let j = 0; j < rem; j++) v |= (pcm[n - rem + j] & 0xff) << (8 * j);
      words[w] = v;
    }
  } else { // 24-bit
    let w = 0, shift = 0;
    for (let i = 0; i < n; i++) {
      const v = pcm[i];
      words[w] |= (v & 0xff) << shift;
      shift += 8; if (shift === 32) { w++; shift = 0; }
      words[w] |= ((v >> 8) & 0xff) << shift;
      shift += 8; if (shift === 32) { w++; shift = 0; }
      words[w] |= ((v >> 16) & 0xff) << shift;
      shift += 8; if (shift === 32) { w++; shift = 0; }
    }
  }

  // MD5 padding: 0x80, zeros, then 64-bit little-endian bit length.
  words[byteLen >> 2] |= 0x80 << ((byteLen & 3) << 3);
  const last = nBlocks * 16 - 1;
  words[last - 1] = ((byteLen << 3) >>> 0);          // low 32 bits of bit length
  words[last] = Math.floor(byteLen / 536870912);      // high bits (byteLen*8 / 2^32)

  let h0 = 0x67452301 | 0, h1 = 0xefcdab89 | 0, h2 = 0x98badcfe | 0, h3 = 0x10325476 | 0;
  const K = MD5_K, S = MD5_S;
  for (let b = 0; b < nBlocks; b++) {
    const off = b << 4;
    let a = h0, bb = h1, c = h2, d = h3;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (bb & c) | (~bb & d); g = i; }
      else if (i < 32) { f = (d & bb) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = bb ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (bb | ~d); g = (7 * i) & 15; }
      const tmp = d;
      d = c;
      c = bb;
      const sum = a + f + K[i] + words[off + g];
      const s = S[i];
      bb = (bb + ((sum << s) | (sum >>> (32 - s)))) | 0;
      a = tmp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + bb) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
  }

  const out = new Uint8Array(16);
  let o = 0;
  for (const h of [h0, h1, h2, h3]) {
    out[o++] = h & 0xff;
    out[o++] = (h >>> 8) & 0xff;
    out[o++] = (h >>> 16) & 0xff;
    out[o++] = (h >>> 24) & 0xff;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Subframe analysis
// ---------------------------------------------------------------------------
// Residuals of the FIXED predictors are the finite differences:
//   order 0: r[i] = s[i]
//   order 1: r[i] = s[i] - s[i-1]
//   order 2: r[i] = s[i] - 2 s[i-1] + s[i-2]        (second difference)
//   order 3 / 4: third / fourth difference
// For order o, res_o[t] is the residual of sample t + o; valid for
// t in [0, n - o). The subframe stores the first o samples as warm-up and the
// residuals for samples [o, n).

// Largest partition order usable for blocksize n and predictor order o:
// n must divide evenly into 2^p partitions and the first partition must hold
// at least one residual ((n >> p) - o >= 1).
function maxPorderFor(n, order, cap) {
  let p = cap;
  while (p > 0 && ((n & ((1 << p) - 1)) !== 0 || (n >>> p) < order + 1)) p--;
  return p;
}

// Heuristic Rice parameter: for zigzag values with mean m, the optimal k is
// around log2(0.693 * m). Exact refinement happens in evalExact().
function heuristicK(sum, m) {
  if (sum <= 0 || m <= 0) return 0;
  const mean = sum / m;
  if (mean < 2) return 0;
  const k = Math.floor(Math.log2(mean * 0.6931471805599453));
  return k < 0 ? 0 : k > 14 ? 14 : k;
}

// Build per-partition zigzag sums (all partition orders 0..P) for residual
// array R of predictor order o; returns max |residual| (for the escape check).
function buildSums(st, R, o, n, P) {
  const L = n >>> P;
  const bottom = st.sums[P];
  const np = 1 << P;
  let maxAbs = 0;
  let t = 0;
  for (let j = 0; j < np; j++) {
    let s = 0;
    const tEnd = (j + 1) * L - o;
    for (; t < tEnd; t++) {
      const r = R[t];
      if (r < 0) {
        const a = -r;
        if (a > maxAbs) maxAbs = a;
        s -= r + r + 1;          // zigzag: -2r - 1
      } else {
        if (r > maxAbs) maxAbs = r;
        s += r + r;              // zigzag: 2r
      }
    }
    bottom[j] = s;
  }
  for (let p = P - 1; p >= 0; p--) {
    const src = st.sums[p + 1];
    const dst = st.sums[p];
    const c = 1 << p;
    for (let j = 0; j < c; j++) dst[j] = src[j + j] + src[j + j + 1];
  }
  return maxAbs;
}

// Fast cost estimate (bits) for (order o, partition order p). Uses the
// continuous approximation sum(u)/2^k + m*(k+1) — an upper bound of the exact
// Rice cost, good enough to rank candidates.
function estimateBits(st, o, p, n, subBps, escapeOK) {
  const sums = st.sums[p];
  const np = 1 << p;
  const L = n >>> p;
  let bits = 14 + o * subBps + np * 4; // subframe hdr + warm-up + residual hdr + Rice params
  for (let j = 0; j < np; j++) {
    const m = j === 0 ? L - o : L;
    const S = sums[j];
    let est;
    if (S <= 0) {
      est = m; // all-zero partition: k=0, one '1' bit per sample
    } else {
      const k = heuristicK(S, m);
      est = S / P2[k] + m * (k + 1);
      if (k < 14) {
        const e2 = S / P2[k + 1] + m * (k + 2);
        if (e2 < est) est = e2;
      }
    }
    if (escapeOK && m * subBps < est) est = m * subBps;
    bits += est;
  }
  return bits;
}

// Exact Rice cost for (order o, partition order p): fills st.kp[0..2^p-1]
// with the best parameter per partition (0..14, or 15 = escape) and returns
// the exact total bit count.
function evalExact(st, R, o, p, n, subBps, escapeOK, kSpan) {
  const np = 1 << p;
  const L = n >>> p;
  const kp = st.kp;
  let bits = 14 + o * subBps + np * 4;
  for (let j = 0; j < np; j++) {
    const t0 = j === 0 ? 0 : j * L - o;
    const t1 = (j + 1) * L - o;
    const m = t1 - t0;
    let S = 0;
    for (let t = t0; t < t1; t++) {
      const r = R[t];
      S += r < 0 ? -(r + r + 1) : r + r;
    }
    const k0 = heuristicK(S, m);
    let klo = k0 - kSpan;
    let khi = k0 + kSpan;
    if (klo < 0) klo = 0;
    if (khi > 14) khi = 14;
    let bestB = 0x7fffffff;
    let bestK = klo;
    for (let k = klo; k <= khi; k++) {
      let qs = 0;
      for (let t = t0; t < t1; t++) {
        const r = R[t];
        qs += (((r << 1) ^ (r >> 31)) >>> k);
      }
      const b = qs + m * (k + 1);
      if (b < bestB) { bestB = b; bestK = k; }
    }
    if (khi < 14) { // heavy-tail safety: always consider k = 14
      let qs = 0;
      for (let t = t0; t < t1; t++) {
        const r = R[t];
        qs += (((r << 1) ^ (r >> 31)) >>> 14);
      }
      const b = qs + m * 15;
      if (b < bestB) { bestB = b; bestK = 14; }
    }
    if (escapeOK) { // raw subBps-bit values, no Rice coding
      const b = m * subBps;
      if (b < bestB) { bestB = b; bestK = 15; }
    }
    kp[j] = bestK;
    bits += bestB;
  }
  return bits;
}

// Analyze one channel of a block; picks CONSTANT / VERBATIM / best FIXED
// (order + Rice partitioning). Fills st.plan (valid until the next call).
//   ch     : Int32Array with the block's samples for this channel
//   subBps : bits per sample for this subframe (bps + 1 for side channels)
function analyzeChannel(st, ch, n, subBps) {
  const lvl = st.level;
  const oMax = Math.min(lvl.maxOrder, n - 1);

  // CONSTANT check (min === max) and VERBATIM cost.
  let mn = ch[0], mx = ch[0];
  for (let i = 1; i < n; i++) {
    const v = ch[i];
    if (v < mn) mn = v;
    else if (v > mx) mx = v;
  }
  const isConst = mn === mx;
  const constBits = 8 + subBps;
  const verbBits = 8 + n * subBps;

  // Finite differences res[1..oMax] (res[0] is ch itself).
  const res = st.res;
  for (let o = 1; o <= oMax; o++) {
    const src = o === 1 ? ch : res[o - 1];
    const dst = res[o];
    const len = n - o;
    for (let t = 0; t < len; t++) dst[t] = src[t + 1] - src[t];
  }

  // Rank (order, partition order) candidates by estimated cost.
  const topN = lvl.topN;
  const tEst = [Infinity, Infinity, Infinity];
  const tO = [0, 0, 0];
  const tP = [0, 0, 0];
  let combos = 0;
  for (let o = 0; o <= oMax; o++) {
    const R = o === 0 ? ch : res[o];
    const P = maxPorderFor(n, o, lvl.maxP);
    const maxAbs = buildSums(st, R, o, n, P);
    // Escape partitions store raw subBps-bit values, so every residual must
    // fit in subBps bits (order-0 always does; higher orders may not).
    st.escapeOK[o] = maxAbs < (1 << (subBps - 1)) ? 1 : 0;
    for (let p = 0; p <= P; p++) {
      const est = estimateBits(st, o, p, n, subBps, st.escapeOK[o]);
      if (combos < topN || est < tEst[topN - 1]) {
        let i = combos < topN ? combos++ : topN - 1;
        while (i > 0 && tEst[i - 1] > est) {
          tEst[i] = tEst[i - 1]; tO[i] = tO[i - 1]; tP[i] = tP[i - 1];
          i--;
        }
        tEst[i] = est; tO[i] = o; tP[i] = p;
      }
    }
  }

  // Exact-score the top candidates and keep the best parameters.
  let bestBits = Infinity;
  let bestO = 0, bestP = 0;
  for (let c = 0; c < combos; c++) {
    const o = tO[c];
    const p = tP[c];
    const R = o === 0 ? ch : res[o];
    const b = evalExact(st, R, o, p, n, subBps, st.escapeOK[o], lvl.kSpan);
    if (b < bestBits) {
      bestBits = b;
      bestO = o;
      bestP = p;
      st.kpBest.set(st.kp.subarray(0, 1 << p));
    }
  }

  const plan = st.plan;
  if (isConst && constBits <= verbBits && constBits <= bestBits) {
    plan.type = 0; // CONSTANT
    plan.constVal = ch[0];
    plan.bits = constBits;
  } else if (verbBits <= bestBits) {
    plan.type = 1; // VERBATIM
    plan.bits = verbBits;
  } else {
    plan.type = 2; // FIXED
    plan.order = bestO;
    plan.porder = bestP;
    plan.kparams = st.kpBest;
    plan.bits = bestBits;
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Subframe writing
// ---------------------------------------------------------------------------

// Write the Rice-coded residual (method 0b00, 4-bit parameters).
// Bit accumulation is inlined for speed. Capacity for plan.bits must already
// be ensured by the caller.
function writeResidual(bw, R, n, o, p, kp, subBps) {
  let buf = bw.buf;
  let len = bw.len;
  let acc = bw.acc;
  let nb = bw.nbits;
  const L = n >>> p;
  const np = 1 << p;
  const escMask = (1 << subBps) - 1;

  // coding method (2 bits, 0b00) + partition order (4 bits)
  acc = (acc << 6) | p;
  nb += 6;

  for (let j = 0; j < np; j++) {
    const k = kp[j];
    acc = (acc << 4) | k; // Rice parameter (4 bits)
    nb += 4;
    while (nb >= 8) { nb -= 8; buf[len++] = (acc >>> nb) & 0xff; }

    const t0 = j === 0 ? 0 : j * L - o;
    const t1 = (j + 1) * L - o;

    if (k === 15) {
      // escape: raw signed subBps-bit residuals
      for (let t = t0; t < t1; t++) {
        acc = (acc << subBps) | (R[t] & escMask);
        nb += subBps;
        while (nb >= 8) { nb -= 8; buf[len++] = (acc >>> nb) & 0xff; }
      }
    } else {
      const kmask = k === 0 ? 0 : (1 << k) - 1;
      for (let t = t0; t < t1; t++) {
        const r = R[t];
        const u = (r << 1) ^ (r >> 31); // zigzag
        let q = u >>> k;
        while (q >= 24) { // unary zeros in chunks
          acc = acc << 24;
          nb += 24;
          while (nb >= 8) { nb -= 8; buf[len++] = (acc >>> nb) & 0xff; }
          q -= 24;
        }
        acc = (acc << (q + 1)) | 1; // q zero bits then the unary '1'
        nb += q + 1;
        while (nb >= 8) { nb -= 8; buf[len++] = (acc >>> nb) & 0xff; }
        if (k > 0) {
          acc = (acc << k) | (u & kmask);
          nb += k;
          while (nb >= 8) { nb -= 8; buf[len++] = (acc >>> nb) & 0xff; }
        }
      }
    }
  }
  bw.len = len;
  bw.acc = acc;
  bw.nbits = nb;
}

function writeSubframe(st, bw, plan, ch, n, subBps) {
  bw.ensure((plan.bits >> 3) + 8);
  const typeCode = plan.type === 0 ? 0 : plan.type === 1 ? 1 : 8 + plan.order;
  bw.writeBits(0, 1);          // zero padding bit
  bw.writeBits(typeCode, 6);   // subframe type
  bw.writeBits(0, 1);          // no wasted bits
  const mask = (1 << subBps) - 1;
  if (plan.type === 0) {
    bw.writeBits(plan.constVal & mask, subBps);
  } else if (plan.type === 1) {
    for (let i = 0; i < n; i++) bw.writeBits(ch[i] & mask, subBps);
  } else {
    const o = plan.order;
    for (let i = 0; i < o; i++) bw.writeBits(ch[i] & mask, subBps); // warm-up
    const R = o === 0 ? ch : st.res[o];
    writeResidual(bw, R, n, o, plan.porder, plan.kparams, subBps);
  }
}

// ---------------------------------------------------------------------------
// Frame encoding
// ---------------------------------------------------------------------------

// Quick Rice-model cost (bits) from a sum of |order-2 residuals|.
function riceEst(sum, m) {
  if (sum <= 0 || m <= 0) return m;
  const k = heuristicK(sum * 2, m); // zigzag sum ~ 2 * |residual| sum
  return sum * 2 / P2[k] + m * (k + 1);
}

function encodeFrame(st, frameIdx, n) {
  const bw = st.bw;
  const pcm = st.pcm;
  const nch = st.channels;
  const base = frameIdx * BLOCK_SIZE * nch;

  // De-interleave this block's samples.
  for (let c = 0; c < nch; c++) {
    const dst = st.ch[c];
    let idx = base + c;
    for (let i = 0; i < n; i++) { dst[i] = pcm[idx]; idx += nch; }
  }

  // ---- stereo decorrelation decision -------------------------------------
  // mode 0 = independent, 1 = left/side, 2 = right/side, 3 = mid/side
  let mode = 0;
  let computedSM = false;
  if (nch === 2) {
    if (st.forceMode !== 0) {
      mode = st.forceMode;
    } else if (st.level.stereo && n >= 3) {
      const l = st.ch[0], r = st.ch[1], side = st.side, mid = st.mid;
      for (let i = 0; i < n; i++) {
        const a = l[i], b = r[i];
        side[i] = a - b;
        mid[i] = (a + b) >> 1;
      }
      computedSM = true;
      // Estimate each variant by the sum of |order-2 fixed residuals|.
      let sL = 0, sR = 0, sSide = 0, sMid = 0;
      for (let i = 2; i < n; i++) {
        let d = l[i] - 2 * l[i - 1] + l[i - 2]; sL += d < 0 ? -d : d;
        d = r[i] - 2 * r[i - 1] + r[i - 2]; sR += d < 0 ? -d : d;
        d = side[i] - 2 * side[i - 1] + side[i - 2]; sSide += d < 0 ? -d : d;
        d = mid[i] - 2 * mid[i - 1] + mid[i - 2]; sMid += d < 0 ? -d : d;
      }
      const m2 = n - 2;
      const eL = riceEst(sL, m2);
      const eR = riceEst(sR, m2);
      // Side channels are stored with bps+1 bits per sample, but Rice cost
      // depends on residual magnitude rather than bps; a small flat penalty
      // (0.25 bits/sample) corrects the order-2 estimate's bias — tuned
      // empirically against the golden files (it must not tip uncorrelated
      // stereo into a side mode: a full n is far too aggressive).
      const eSide = riceEst(sSide, m2) + (n >> 2);
      const eMid = riceEst(sMid, m2);
      const cIndep = eL + eR;
      const cLS = eL + eSide;
      const cRS = eSide + eR;
      const cMS = eMid + eSide;
      mode = 3;
      let best = cMS;
      if (cLS < best) { best = cLS; mode = 1; }
      if (cRS < best) { best = cRS; mode = 2; }
      if (cIndep < best) { best = cIndep; mode = 0; }
    }
  }
  if (mode !== 0 && !computedSM) {
    // forced mode (or forced + tiny block): compute side/mid now
    const l = st.ch[0], r = st.ch[1], side = st.side, mid = st.mid;
    for (let i = 0; i < n; i++) {
      const a = l[i], b = r[i];
      side[i] = a - b;
      mid[i] = (a + b) >> 1;
    }
  }

  // Channel list: [data, subBps] in the order subframes must appear.
  // right/side stores the side channel FIRST, then right (per the spec).
  const bps = st.bps;
  let chanCode;
  let chan0, bps0, chan1, bps1;
  if (nch === 1) {
    chanCode = 0;
    chan0 = st.ch[0]; bps0 = bps; chan1 = null; bps1 = 0;
  } else if (mode === 1) { // left/side
    chanCode = 8;
    chan0 = st.ch[0]; bps0 = bps; chan1 = st.side; bps1 = bps + 1;
  } else if (mode === 2) { // right/side
    chanCode = 9;
    chan0 = st.side; bps0 = bps + 1; chan1 = st.ch[1]; bps1 = bps;
  } else if (mode === 3) { // mid/side
    chanCode = 10;
    chan0 = st.mid; bps0 = bps; chan1 = st.side; bps1 = bps + 1;
  } else { // independent
    chanCode = nch - 1;
    chan0 = st.ch[0]; bps0 = bps; chan1 = st.ch[1]; bps1 = bps;
  }

  // ---- frame header -------------------------------------------------------
  const frameStart = bw.len; // byte-aligned here
  bw.ensure(32);
  bw.writeBits(0x3ffe, 14); // sync
  bw.writeBits(0, 1);       // reserved
  bw.writeBits(0, 1);       // blocking strategy: fixed blocksize (frame number)
  const bsCode = n === BLOCK_SIZE ? 12 : blockCodeFor(n);
  bw.writeBits(bsCode, 4);
  bw.writeBits(st.srCode, 4);
  bw.writeBits(chanCode, 4);
  bw.writeBits(st.bpsCode, 3);
  bw.writeBits(0, 1);       // reserved
  writeUtf8Num(bw, frameIdx);
  if (bsCode === 6) bw.writeBits(n - 1, 8);
  else if (bsCode === 7) bw.writeBits(n - 1, 16);
  bw.writeBits(crc8(bw.buf, frameStart, bw.len), 8);

  // ---- subframes ------------------------------------------------------------
  const plan0 = analyzeChannel(st, chan0, n, bps0);
  writeSubframe(st, bw, plan0, chan0, n, bps0);
  if (chan1 !== null) {
    const plan1 = analyzeChannel(st, chan1, n, bps1);
    writeSubframe(st, bw, plan1, chan1, n, bps1);
  }
  for (let c = 2; c < nch; c++) { // >2 channels: plain independent subframes
    const pl = analyzeChannel(st, st.ch[c], n, bps);
    writeSubframe(st, bw, pl, st.ch[c], n, bps);
  }

  // ---- frame footer ---------------------------------------------------------
  bw.padToByte();
  bw.ensure(2);
  bw.writeBits(crc16(bw.buf, frameStart, bw.len), 16);

  const size = bw.len - frameStart;
  if (st.minFS === 0 || size < st.minFS) st.minFS = size;
  if (size > st.maxFS) st.maxFS = size;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function encodeFlac(pcmInt16, sampleRate, channels, options = {}) {
  if (!(pcmInt16 instanceof Int16Array)) {
    throw new TypeError('encodeFlac: pcmInt16 must be an Int16Array of interleaved samples');
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 655350) {
    throw new RangeError(`encodeFlac: sampleRate must be an integer in [1, 655350], got ${sampleRate}`);
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
    throw new RangeError(`encodeFlac: channels must be an integer in [1, 8], got ${channels}`);
  }
  if (pcmInt16.length % channels !== 0) {
    throw new RangeError(`encodeFlac: pcmInt16 length (${pcmInt16.length}) is not a multiple of channels (${channels})`);
  }

  const bps = options.bitsPerSample === undefined ? 16 : options.bitsPerSample;
  if (bps !== 8 && bps !== 16 && bps !== 24) {
    throw new RangeError(`encodeFlac: bitsPerSample must be 8, 16 or 24, got ${bps}`);
  }
  let compression = options.compression === undefined ? 5 : options.compression;
  if (typeof compression !== 'number' || !Number.isFinite(compression)) {
    throw new TypeError(`encodeFlac: compression must be a number 0-8, got ${compression}`);
  }
  compression = Math.max(0, Math.min(8, Math.round(compression)));
  let padding = options.padding === undefined ? 4096 : options.padding;
  if (typeof padding !== 'number' || !Number.isFinite(padding)) {
    throw new TypeError(`encodeFlac: padding must be a non-negative number, got ${padding}`);
  }
  padding = Math.max(0, Math.min(1048575, Math.floor(padding)));

  const totalSamples = pcmInt16.length / channels;

  // For sub-16-bit output the samples must fit the narrower range.
  if (bps < 16) {
    const lim = 1 << (bps - 1);
    for (let i = 0; i < pcmInt16.length; i++) {
      const v = pcmInt16[i];
      if (v >= lim || v < -lim) {
        throw new RangeError(`encodeFlac: sample ${i} (${v}) does not fit in ${bps} bits`);
      }
    }
  }

  const md5 = md5Pcm(pcmInt16, bps);

  const pcmBytes = pcmInt16.length * (bps >> 3);
  const st = {
    pcm: pcmInt16,
    channels,
    bps,
    level: LEVELS[compression],
    forceMode: MODE_IDS[options._forceMode] ?? 0, // internal/testing hook
    bw: new BitWriter(64 + padding + pcmBytes + (pcmBytes >> 3) + 8192),
    ch: [],
    side: null,
    mid: null,
    res: [null,
      new Int32Array(BLOCK_SIZE), new Int32Array(BLOCK_SIZE),
      new Int32Array(BLOCK_SIZE), new Int32Array(BLOCK_SIZE)],
    sums: [],
    kp: new Uint8Array(1 << MAX_PARTITION_ORDER),
    kpBest: new Uint8Array(1 << MAX_PARTITION_ORDER),
    escapeOK: new Uint8Array(5),
    plan: { type: 0, order: 0, porder: 0, kparams: null, bits: 0, constVal: 0 },
    srCode: SR_CODES[sampleRate] ?? 0,
    bpsCode: bps === 8 ? 1 : bps === 16 ? 4 : 6,
    minFS: 0,
    maxFS: 0,
  };
  for (let c = 0; c < channels; c++) st.ch.push(new Int32Array(BLOCK_SIZE));
  if (channels === 2) {
    st.side = new Int32Array(BLOCK_SIZE);
    st.mid = new Int32Array(BLOCK_SIZE);
  }
  for (let p = 0; p <= MAX_PARTITION_ORDER; p++) st.sums.push(new Float64Array(1 << p));

  const bw = st.bw;

  // ---- "fLaC" + metadata ----------------------------------------------------
  bw.buf[0] = 0x66; bw.buf[1] = 0x4c; bw.buf[2] = 0x61; bw.buf[3] = 0x43; // fLaC
  bw.len = 4;
  bw.writeBits(padding > 0 ? 0x00 : 0x80, 8); // metadata header: type 0 (STREAMINFO)
  bw.writeBits(34, 24);                       // length

  // STREAMINFO (34 bytes). min/max blocksize stay at the fixed block size,
  // matching libFLAC (the last frame may be shorter; its true size is in its
  // own header). Frame sizes are patched in after encoding.
  bw.writeBits(BLOCK_SIZE, 16);               // min blocksize
  bw.writeBits(BLOCK_SIZE, 16);               // max blocksize
  const fsOff = bw.len;                       // == 12
  bw.writeBits(0, 24);                        // min framesize (patched)
  bw.writeBits(0, 24);                        // max framesize (patched)
  bw.writeBits(sampleRate, 20);
  bw.writeBits(channels - 1, 3);
  bw.writeBits(bps - 1, 5);
  bw.writeBits(Math.floor(totalSamples / 16777216), 12); // total samples, 36 bits
  bw.writeBits(totalSamples % 16777216, 24);
  for (let i = 0; i < 16; i++) bw.writeBits(md5[i], 8); // MD5 of unencoded PCM

  if (padding > 0) {
    bw.ensure(4 + padding);
    bw.writeBits(0x81, 8);     // last metadata block + type 1 (PADDING)
    bw.writeBits(padding, 24);
    bw.buf.fill(0, bw.len, bw.len + padding);
    bw.len += padding;
  }

  // ---- frames -----------------------------------------------------------------
  const nFull = Math.floor(totalSamples / BLOCK_SIZE);
  const tail = totalSamples % BLOCK_SIZE;
  for (let f = 0; f < nFull; f++) encodeFrame(st, f, BLOCK_SIZE);
  if (tail > 0) encodeFrame(st, nFull, tail);

  // ---- patch min/max framesize (byte-aligned 24-bit fields at offset 12) ----
  if (st.minFS > 0) {
    const buf = bw.buf;
    buf[fsOff] = (st.minFS >> 16) & 0xff;
    buf[fsOff + 1] = (st.minFS >> 8) & 0xff;
    buf[fsOff + 2] = st.minFS & 0xff;
    buf[fsOff + 3] = (st.maxFS >> 16) & 0xff;
    buf[fsOff + 4] = (st.maxFS >> 8) & 0xff;
    buf[fsOff + 5] = st.maxFS & 0xff;
  }

  return bw.buf.slice(0, bw.len);
}
