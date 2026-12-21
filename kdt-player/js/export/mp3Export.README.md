# mp3Export — MP3 export via vendored lamejs

`js/export/mp3Export.js` encodes the player's rendered PCM (interleaved
`Int16Array`) to MP3 using **lamejs**, the LAME MP3 encoder compiled to
JavaScript, vendored at `js/vendor/lame.min.js`.

## License compliance (LGPL-3.0 inside this GPL-3.0 repository)

- **lamejs is LGPL-3.0.** It is a JavaScript build of LAME (`lame` by the LAME
  project), which is licensed under the GNU LGPL. See the header comment of
  `js/vendor/lame.min.js` for full provenance (source URL, version, download
  date, SHA-256 of the pristine upstream file).
- **LGPL-3.0 is GPL-compatible.** Section 3 of the LGPL-3.0 ("Combining
  Different License Terms") explicitly allows LGPL work to be relicensed/
  combined under the GPL-3.0; this repository (GPL-3.0) may therefore include
  and distribute lamejs as part of the combined work, which remains GPL-3.0
  as a whole.
- **What we ship:** the upstream `lame.min.js` **byte-for-byte unmodified**
  (verifiable via the documented SHA-256), plus
  1. a prepended comment header documenting provenance/license/checksum, and
  2. an appended UMD-style footer (search `VENDORED-FOOTER` in the file) so the
     file can also be consumed as a CommonJS module / side-effect ESM import.
  No encoder logic was changed.
- **Obligations we satisfy:** keeping the license notice and copyright, stating
  what was changed and where to get the original (the header comment does all
  of this), and passing the source along with the application (vendored file,
  not an obfuscated remote fetch).

## Usage

### Browser

Include the vendor build, then import the wrapper:

```html
<script src="js/vendor/lame.min.js"></script>   <!-- defines global `lamejs` -->
<script type="module">
  import { encodeMp3 } from './js/export/mp3Export.js';
  // pcm: Int16Array interleaved L,R,L,R... ; sr: 44100 ; ch: 2
  const mp3 = encodeMp3(pcm, 44100, 2, { bitrate: 192 });
  const blob = new Blob([mp3], { type: 'audio/mpeg' });
</script>
```

(A side-effect `import './vendor/lame.min.js'` before the first encode works
too — the vendored footer installs the global.)

### Node (>= 22.3)

Nothing extra to load; the wrapper reads `js/vendor/lame.min.js` itself:

```js
import { encodeMp3 } from './js/export/mp3Export.js';
const mp3 = encodeMp3(pcm, 44100, 2);          // Uint8Array of .mp3 bytes
import { writeFileSync } from 'node:fs';
writeFileSync('out.mp3', mp3);
```

## API

```js
encodeMp3(pcmInt16, sampleRate, channels, options = {})  // → Uint8Array (.mp3)
```

| Parameter     | Type        | Notes                                                        |
|---------------|-------------|--------------------------------------------------------------|
| `pcmInt16`    | `Int16Array`| Interleaved PCM (mono: plain samples; stereo: L,R,L,R,...). A plain `Array` is also accepted. |
| `sampleRate`  | `number`    | Must be a standard MPEG audio rate: **44100, 48000, 32000, 24000, 22050, 16000, 11025 or 8000**. Anything else throws — lamejs/LAME cannot encode other rates. |
| `channels`    | `number`    | 1 (mono) or 2 (stereo). Stereo input length must be even.    |

### Options

| Option    | Default | Notes                                                          |
|-----------|---------|----------------------------------------------------------------|
| `bitrate` | `192`   | CBR target in kbps. Must be a legal MPEG Layer III rate for the sample rate — MPEG-1 (32/44.1/48 kHz): 32–320 (32,40,48,56,64,80,96,112,128,160,192,224,256,320); MPEG-2/2.5 (≤ 24 kHz): 8–160 (…,144,160). Invalid values throw with the legal list. |
| `quality` | `2`     | LAME algorithm quality, 0 (best, slowest) – 9 (worst, fastest). Validated but **currently a no-op**: the vendored lamejs 1.2.1 build hardcodes LAME quality = 3 inside `Mp3Encoder` and exposes no way to change it. (3 is LAME's own default and already high quality.) The option is kept so the API is forward-compatible with builds that expose it. |

### Behavior / lamejs quirks handled

- Input is de-interleaved into one `Int16Array` per channel (`lamejs.Mp3Encoder`
  takes separate channel buffers; mono takes a single argument).
- Encoding runs in **1152-sample blocks** (MPEG-1 Layer III granule size),
  matching lamejs' internal block handling; the encoder is **flushed** at the
  end so the final partial frame is emitted.
- Output chunks are concatenated into a single `Uint8Array` (raw MPEG frames,
  **no ID3 tag** and no VBR/Info tag — lamejs is configured with
  `bWriteVbrTag=false`, `write_id3tag_automatic=false`).
- The encoder is deterministic: identical input + settings ⇒ identical bytes.

## Tests

```
node tests/node/mp3Export.test.mjs
```

Encodes a 440 Hz sine at 128/192/320 kbps (stereo) and mono, checks MP3 frame
sync / plausible sizes / determinism, and — when `ffmpeg` is available —
decodes the results and verifies duration and decode cleanliness.
