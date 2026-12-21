// wav.js — 16/24-bit PCM WAV writer.

export function encodeWav(pcmInt16, sampleRate, channels, bitsPerSample = 16) {
  const frames = Math.floor(pcmInt16.length / channels);
  const bytesPerSample = bitsPerSample / 8;
  const dataBytes = frames * channels * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const wtag = (off, s) => { for (let i = 0; i < s.length; i++) u8[off + i] = s.charCodeAt(i); };
  wtag(0, 'RIFF'); dv.setUint32(4, 36 + dataBytes, true); wtag(8, 'WAVE');
  wtag(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true); dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * channels * bytesPerSample, true);
  dv.setUint16(32, channels * bytesPerSample, true); dv.setUint16(34, bitsPerSample, true);
  wtag(36, 'data'); dv.setUint32(40, dataBytes, true);
  let off = 44;
  if (bitsPerSample === 16) {
    for (let i = 0; i < frames * channels; i++) { dv.setInt16(off, pcmInt16[i], true); off += 2; }
  } else if (bitsPerSample === 24) {
    for (let i = 0; i < frames * channels; i++) {
      const v = pcmInt16[i] * 256; // scale 16 → 24
      dv.setUint8(off, v & 0xFF); dv.setUint8(off + 1, (v >> 8) & 0xFF); dv.setUint8(off + 2, (v >> 16) & 0xFF);
      off += 3;
    }
  } else throw new Error('bitsPerSample must be 16 or 24');
  return new Uint8Array(buf);
}
