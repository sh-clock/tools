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
pairs share a name: `C.KDT` + `C.VAB`).

## Features

- **Drag & drop** `.KDT` + `.VAB` pairs — one playlist track per pair (split
  `.VH`+`.VB` banks are concatenated automatically)
- **Two engines** — *Hardware* (byte-identical PS1 path) and *Modern* (same
  driver, float32 synthesis, no console effects)
- **Fast playback**: starts after ~1 s of lead while the deterministic render
  continues in the background; **seek is instant** anywhere already rendered,
  and races ahead of the frontier beyond it (on live loop streams the slider
  reaches ~30 s past the playhead); completed renders are cached
  (multi-key LRU)
- **Loop (∞)**: the driver never stops — it streams exactly as the game does,
  ended gracefully (key-off + release tail) only at the 480 s cap
- **Standalone room VABs**: drop a lone `MAP302.VAB`-style ambient bank —
  loaded into the game's Ambient slot at the game's per-room reverb depth, all
  audible tones keyed through the real SFX path (see the scope notes below)
- **Playlists** — multiple playlists, click to play, next/prev, shuffle,
  repeat (off / all / one), drag-reorder (grip handle), remove (the file is
  deleted from browser storage once no playlist references it), inline rename
  (double-click or ✎); everything persists in IndexedDB across reloads
- **Game BGM layers** — per-song channel→layer map from the game code, togglable
  live (playing or paused); *Raw volumes* mode plays the file's own volume data
- **Live visualization** — zoomable piano roll (wheel/buttons/drag-pan; a pure
  view transform — zooming never pauses audio), 24 voice meters from real
  engine snapshots, spectrum analyzer
- **Exports** — `.mid` (game or intended timing), `.sf2` (the VAB as a
  SoundFont), and rendered audio: `.wav` / `.flac` / `.mp3` with quality
  settings; **Full track** (default) or the first N seconds

## Scope & accuracy notes

- **XA audio is out of scope by nature**: voice lines, cutscene/movie audio and
  the ending-credits songs are CD-XA streams decoded by the CD controller —
  there is no XA waveform inside any `.KDT`/`.VAB` file, so a KDT/VAB player has
  nothing to synthesize for them (verified against the game code; see
  `../WORKLOG.md`).
- **Ambient tracks are all-tones previews**: a standalone room VAB has no event
  script, so the player keys every audible tone (the real `SdVoKeyOn`/`SdUtKeyOnV`
  chain) at full volume; in-game, a room script triggers individual sounds from
  the same bank. The bank itself, its slot, reverb depth and looping VAG
  behaviour are exactly the game's.

## Layout

```
js/core/    engines + game driver ports
  engine.js       KdtEngine base; HwEngine (SPU) + ModernEngine (ModernSpu)
  spu.js          PS1 SPU emulation (verbatim swanstation port; byte-identical)
  modernSpu.js    modern float32 backend: same Voice/ADSR/decode, cubic taps
  libsd.js        Konami sequencer (verbatim silent-hill-decomp port)
  libspu.js       PsyQ libspu shim (verbatim)
  layers.js       game BGM layer model (verbatim from sd_dat.c/song_control.c)
  ambient.js      standalone-VAB tables (37 ambient banks, tasks + the game's
                  per-room reverb depths, verbatim from sd_dat.c)
  fulltrack.js    full-track renderer: loop-back/end detection + release tail,
                  30 Hz voice snapshots, event collection, cancellation
  constants.js    PsyQ/libsd constants + game BGM constants
  tables.js       PitchTbl / random_tbl / gauss table (verbatim)
js/audio/
  player.js       StreamPlayer — chunked WebAudio streaming (1 s sealed chunks,
                  retention window, frontier-racing seeks)
js/library.js     IndexedDB persistence: files (refcounted delete-when-
                  unreferenced), playlists, rename (stem preserved), meta
js/viz/
  visualizer.js   zoomable piano roll (event timestamps + live frontier feed)
                 + voice meters (snapshots) + spectrum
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
node tests/node/compare.js --extra        # full/loop/capoff/authored/ambient
                                          # goldens, byte-identical incl. tails
node tests/node/ambientTables.test.mjs    # ambient tables vs the decomp
node tests/node/modernEngine.test.mjs     # modern parity + full-track pipeline
node tests/node/stress_corpus.test.mjs    # every game song, both engines
python3 tests/browser/e2e_playwright.py   # 54-check E2E (real page, real clicks,
                                          # browser exports vs C goldens)
python3 tests/browser/visual_audit.py     # 31-check pixel audit (empty/playing/
                                          # resize/zoom/ambient/loop-on phases)
```

The accuracy contract between the two engines (what *Modern* must reproduce
exactly): the note event stream, per-voice ADSR/pitch registers (30 Hz
snapshots), loop-back instants, and the decoded ADPCM windows — all asserted
in `tests/node/modernEngine.test.mjs`. The sanctioned differences are only:
cubic vs gauss interpolation, float vs int16 mix arithmetic, and the absence
of the PS1 reverb network / noise / saturation.
