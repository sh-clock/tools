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

**Modern mode plays the same tracks through the same driver, with a modern
synthesis path** (from scratch, no third-party synth): the identical
`libsd`/`libspu` sequencing (same events, timings, ADSR envelopes, volumes, pans —
proven by exact event-stream and 30 Hz voice-register parity tests), but rendered
in float32: verbatim per-voice ADPCM decode, cubic Hermite interpolation, float
mixing, and no console effects (no PS1 reverb network, no gauss table, no int16
saturation).

No game assets are included — bring your own extracted `.KDT` + `.VAB` files
(extract them from your disc's `SILENT.`/`HILL.` containers with e.g.
[silentassets](https://github.com/Vatuu/silent-hill-decomp/tree/master/tools/silentassets);
pairs share a name: `C.KDT` + `C.VAB`, and any lone `.VAB` (e.g. `MAP302.VAB`
room ambience) plays standalone. Each retail `.KDT` actually contains two
concatenated `KDT1` sequences — the second is a truncated byte-identical
duplicate; the game loads only the first (its `fileSize` in the game's audio
table ends exactly at the second header), and so does this player.

## Features

- **Drag & drop** `.KDT` + `.VAB` pairs — one playlist track per pair (split
  `.VH`+`.VB` banks are concatenated automatically)
- **Two engines** — *Hardware* (byte-identical PS1 path) and *Modern* (same
  driver, float32 synthesis, no console effects)
- **Streaming playback** (video-buffer style): audio starts after the first
  ~2 s chunk (~100 ms) and the renderer stays ahead of the playhead (~18x
  realtime). **Seeking is instant** — within rendered audio it is a pure buffer
  jump; beyond the frontier the engine state snapshot closest to the target is
  restored (byte-exact, see `tests/node/snapshot.test.mjs`) and only the target
  region is simulated. Both engines behave identically.
- **Game-accurate looping** — repeat *one* renders past the song's loop point:
  the seamless, endless in-game loop (the driver rewinds the sequence itself;
  no replay seam). Repeat *off/all* plays the song once through its loop point
  plus the release tail.
- **Standalone VAB playback** (no KDT): drop a lone `.VAB` for the game's
  ambient path — bank 2 at SPU `0x27630`, the per-file reverb depth from
  `g_Sd_ReverbDepths`, tones keyed through the game's SFX chain
  (`Sd_SfxPlay` volume math → `SdVoKeyOn`/`SdUtKeyOnV`). *Room* mode keys the
  internally-looping VAGs (the drones a room leaves running); *Bank* mode keys
  every audible tone (24-voice limit, extras dropped as the game drops them).
  A looping VAG sounds exactly as long as its own ADSR allows — a drone that
  decays in ~1.2 s does so in-game too (golden-proven); genuinely sustaining
  tones stream forever under repeat-one.
- **Multiple playlists** — tabs: add, rename (double-click), delete; tracks
  persist in browser storage (IndexedDB) and are deleted once no playlist
  references them
- **Track renaming** — double-click a track name
- **Playlist** — click to play, next/prev, shuffle, repeat (off / all / one),
  drag-reorder, remove
- **Game BGM layers** — per-song channel→layer map from the game code, togglable
  live (playing or paused); *Raw volumes* mode plays the file's own volume data
- **Live visualization** — piano roll of the whole song from authoritative event
  timestamps, 24 voice meters from real engine snapshots, spectrum analyzer.
  The piano roll **zooms** (wheel/pinch, drag to pan, double-click resets)
  while audio keeps playing
- **Exports** — `.mid` (game or intended timing), `.sf2` (the VAB as a
  SoundFont), and rendered audio: `.wav` / `.flac` / `.mp3` with quality
  settings; **Full track** (default) or the first N seconds

## Layout

```
js/core/    engines + game driver ports
  engine.js       KdtEngine base; HwEngine (SPU) + ModernEngine (ModernSpu)
  spu.js          PS1 SPU emulation (verbatim swanstation port; byte-identical)
  modernSpu.js    modern float32 backend: same Voice/ADSR/decode, cubic taps
  libsd.js        Konami sequencer (verbatim silent-hill-decomp port)
  libspu.js       PsyQ libspu shim (verbatim)
  layers.js       game BGM layer model (verbatim from sd_dat.c/song_control.c)
  fulltrack.js    full-track renderer: loop-back/end detection + release tail,
                  30 Hz voice snapshots, event collection, cancellation
  constants.js    PsyQ/libsd constants + game BGM constants
  tables.js       PitchTbl / random_tbl / gauss table (verbatim)
js/audio/
  player.js       BufferPlayer — streams the pre-rendered track (instant seek)
js/viz/
  visualizer.js   piano roll (event timestamps) + voice meters (snapshots)
                 + spectrum
js/export/  midi/sf2/wav/flac/mp3 exporters
tests/
  harness/        C reference harness + goldens (the byte-identity proof)
  node/           golden comparison, modern-engine parity tests, corpus stress,
                  exporter suites
  browser/        Playwright E2E (drop→one track, play/seek/pause/next/prev,
                  mode/layer switches mid-play, rapid-next supersede,
                  full-track export, zero page errors)
fonts/      Heebo (SIL OFL 1.1 — see OFL-Heebo.txt)
```

## Testing

```
node tests/node/compare.js --all          # 40/40 golden byte-identity (HW)
node tests/node/modernEngine.test.mjs     # modern parity + full-track pipeline
node tests/node/stress_corpus.test.mjs    # every game song, both engines
bash tests/browser/rapid-next.sh          # Playwright E2E (real page, real clicks)
```

The accuracy contract between the two engines (what *Modern* must reproduce
exactly): the note event stream, per-voice ADSR/pitch registers (30 Hz
snapshots), loop-back instants, and the decoded ADPCM windows — all asserted
in `tests/node/modernEngine.test.mjs`. The sanctioned differences are only:
cubic vs gauss interpolation, float vs int16 mix arithmetic, and the absence
of the PS1 reverb network / noise / saturation.
