# KDT Player

Browser player and converter for Silent Hill (PS1) sequenced music: Konami's **KDT**
tracker format played through the PlayStation's **VAB** sample banks.

**Hardware mode is byte-identical to the game.** Playback is a verbatim port of the
game's own sound driver (`libsd`, from the
[silent-hill-decomp](https://github.com/shdecompilations/silent-hill-decomp) project,
GPL-3.0) running on a PlayStation SPU emulation ported from
[swanstation](https://github.com/libretro/swanstation) (GPL-3.0), sequenced on the
original 577.8704 Hz root-counter clock with the original integer math. The output is
verified **sample-for-sample identical** to the compiled game driver for the entire
soundtrack — see `tests/harness/` to reproduce the proof, and `../WORKLOG.md` for the
full accuracy analysis.

No game assets are included — bring your own extracted `.KDT` + `.VAB` files
(extract them from your disc's `SILENT.`/`HILL.` containers with e.g.
[silentassets](https://github.com/Vatuu/silent-hill-decomp/tree/master/tools/silentassets);
pairs share a name: `C.KDT` + `C.VAB`).

## Features

- **Drag & drop** `.KDT` + `.VAB` pairs (split `.VH`+`.VB` banks are concatenated automatically)
- **Two engines**
  - *Hardware* — the byte-identical PS1 path (default)
  - *Modern* — same sequencer, events, envelopes, pans and mix, rendered through the
    WebAudio graph (AudioBufferSource + gain envelopes + stereo panners + convolution
    reverb + LFO vibrato/pitch-bend)
- **Live visualization** — piano roll with note spans, 24 SPU voice meters with
  ADSR envelopes, spectrum analyzer, per-channel program/volume strips
- **Playlist** — reorder by drag, prev/next, loop, keyboard (Space, Shift+←/→)
- **Layer mixer** — the game fades BGM layers in/out depending on the player's
  location; songs store their channel volumes as zero and the game's layer engine
  raises them. The 16 channel sliders emulate that engine (default: all layers on).
  *Authored mode* plays exactly what the file contains instead.
- **Export** (all client-side, no uploads):
  - `.mid` — SMF type 1, driver-exact timing (`game` mode) or the intended tempo
  - `.sf2` — SoundFont 2 with SPU-exact ADPCM-decoded samples, loop points,
    key ranges and ADSR envelopes
  - `.wav` / `.flac` (levels 0-8) / `.mp3` (96-320 kbps) — rendered through the
    hardware engine (byte-identical samples), 16/24-bit for WAV

## Accuracy notes

- Sequencer: RCNT2 interrupt @ 577.8704 Hz (7328 counter ticks at sysclk/8),
  envelope/LFO tick every 12 interrupts (48.156 Hz) — exactly as the retail game
  (it never registers the vblank path; verified in the decomp sources).
- Voice allocation, pan/volume integer chains, pitch (PitchTbl), vibrato/tremolo/
  random LFOs, portamento, NRPN ADSR edits, pedal, KDT loop markers — all ported
  line-by-line from the driver with matching integer semantics.
- SPU: ADPCM decode (filter tables, shift clamps), gaussian interpolation, ADSR
  (the exact rate table), volume registers, reverb (the game's ROOM preset, work
  area at 0x7D940, depth 20), main volume 0x3F80, KON/KOFF write timing — ported
  from swanstation with DuckStation's batching semantics.
- BGM chain: sequence volume 39 (the game's 40×127/128), VAB loaded at SPU
  address 0x58F50, layer volumes applied ~17 ms after start like the game's
  frame loop does.

## Development

```
js/core/    libsd port (sequencer), spu.js (SPU), libspu.js (PsyQ shim), engine.js
js/audio/   realtime players (HW streaming, modern WebAudio synth)
js/export/  midi/sf2/wav/flac/mp3 encoders
js/viz/     canvas visualizations
tests/node/ test suites (run: node tests/node/<name>.test.mjs)
tests/harness/  the C golden-reference harness (see its README)
```

`tests/node/compare.js --all` runs the byte-identity check against goldens produced
by the C harness (the real game driver code).

## License

GPL-3.0 (matching the upstream projects this ports from). The FLAC/MP3 encoders and
their licenses are documented in their files; `lamejs` is vendored under LGPL-3.0
(see `js/vendor/lame.min.js` header and `js/export/mp3Export.README.md`).
