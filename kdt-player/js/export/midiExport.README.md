# midiExport.js — KDT → Standard MIDI File export

ES module, no dependencies, Node ≥ 18 and browsers.

```js
import { exportMidi } from './js/export/midiExport.js';
const smf = exportMidi(kdtBytes);            // Uint8Array — write as .mid
```

```js
export function exportMidi(kdtBytes, options = {}) // returns Uint8Array (SMF file)
// options: {
//   ppq: 480,               // output division; default = the file's tickdiv
//   includeLoopMarkers: true,
//   tempoMode: 'game',      // 'game' | 'intended'
// }
```

Accepts a `Uint8Array` (Node `Buffer` included) or `ArrayBuffer`; never mutates
its input. Invalid files throw `Error` with a `midiExport:`-prefixed message.
Output is a deterministic pure function (pinned by golden hashes in
`tests/node/midiExport.test.mjs`).

## Source of truth

Event semantics are a re-implementation of the Konami **libsd** sequencer
(`silent-hill-decomp/src/bodyprog/libsd/`, GPL-3.0; verbatim JS port in
`js/core/libsd.js`). Relevant driver functions (C names / decomp addresses):

| driver function | what it defines here |
|---|---|
| `readtrack2` (0x800A81F4) | event decoding + the chain (return) value |
| `readvarinum` (0x800A72B4) | delta varints |
| `midi_file_out` case 2 | track layout, first delta, initial state (channel 0, status note 0, tempo 104) |
| `midi_smf_main` do-while (0x800A8950) | when events fire (the chaining rule) |
| `delta_time_conv` | tickdiv → internal tick conversion |
| `metaevent` case 0x51 | the driver's own us/quarter → BPM → tempo_inc mapping (inverse = 'intended' mode) |

The export is verified against the real driver:
`node tests/node/midiExport.driverCheck.mjs` drives the actual sequencer port
for all 40 SH1 BGM files and compares every fired event (key on/off, CC,
program, pitch bend) per track against the exported file — identical, 40/40.

## File layout (verified against real files + `readheader`/`midi_file_out`)

```
'KDT1' | u32 size | u32 tickdiv (SH1: 480) | u32 trackCount (≤32)
u16 trackSizes[trackCount] @ 0x10
track n data at 0x10 + 2*trackCount + Σ sizes[0..n)
```

`'KDT '` variant: 32-entry size table at 0x10, track data starts at 0x50.
`trackCount` is clamped to 32 exactly like the driver (`readheader`), and the
data start is computed from the clamped count — for a KDT1 file with
`trackCount > 32` that yields 0x50, mirroring the driver bit-for-bit.

## Event mapping (readtrack2 → SMF, one SMF track per KDT track)

| KDT bytes (event byte, data byte) | driver call | exported SMF |
|---|---|---|
| `note<0x80`, vel` (vel&0x7F ≠ 0) | `key_on(ch, note, vel)` | `90|ch note vel` |
| `note<0x80`, 0` (vel&0x7F = 0) | `key_off(ch, note, 0)` | `80|ch note 00` |
| `0xCA` (0x4A) | `key_off(ch, status_value_25, 0)` | `80|ch statusNote 00` |
| `0xCB` (0x4B) | same | same, **but chains** |
| `0xC6 c` (0x46) | `midi_ch_27 = c&0xF` | no event; channel applies to subsequent events |
| `0xC7 c` (0x47) | `tempo2 = ((c&0x7F)*2)+2` (all tracks) | `FF 51 03` (SetTempo, see below) |
| `0xC8 c` (0x48) | `pitch_bend(ch, 0, c&0x7F)` | `E0|ch 00 msb` (c is the MSB, LSB 0) |
| `0xC9 c` (0x49) | `program_change(ch, c&0x7F)` | `C0|ch prog` |
| `0xFF c` (0x7F) | `mf_eof_flag = 1` | End of Track (`FF 2F 00`) at that tick |
| any other `0x80|x c` | `chanmessage(0xB0\|ch, x, c&0x7F)` | `B0|ch ctrl val` **verbatim** (incl. NRPN 0x62/0x63, data entry 0x06, loop CCs) |

`status_value_25` (the note keyed off by 0x4A/0x4B) is the note byte of the
last note event — exactly the driver's running "status" note.

### Event chaining (the critical driver subtlety)

After an event, the driver reads a delta varint **only if `readtrack2` returned
0**. The return value is `(dataByte & 0x80) > 0` — except 0x4A (returns 0) and
0x4B (returns 1). So:

* after **0x4B**: the next event fires on the **same tick** (no delta read);
* after 0x4A: a delta is read (next event later, possibly 0 ticks);
* after any other event (notes included): chained iff the **data/velocity byte
  has bit 7 set** (bit 7 is masked out of the value itself).

Getting this wrong desynchronizes the whole track (real data: 270 × 0x4B,
~5300 chained notes, ~1270 chained CCs across the 40 files). The first event
of each track is always preceded by a delta varint (`midi_file_out` reads it
before playback).

## Timing

Deltas are preserved in KDT tickdiv units — output division = tickdiv (480 for
all SH1 BGM), so exported ticks equal KDT ticks exactly. With `options.ppq`
different from the file's tickdiv, every event time is rescaled:
`outTick = round(kdtTick × ppq / tickdiv)` (each event's absolute time is
rounded independently — no cumulative drift).

## The two tempo modes

The 0x47 data byte `c` gives the sequencer's tempo increment
`T = ((c & 0x7F) * 2) + 2` (even, 2..256). The driver adds `T` to a per-track
u8 accumulator once per RCNT2 interrupt (577.8704 Hz, verified in WORKLOG);
each overflow (sum > 0xFF) consumes one internal delta tick. One quarter note
is `internalTPQ(tickdiv)` internal ticks, where `internalTPQ` is
`delta_time_conv` applied to `tickdiv` (480 → 480/4 = 120; 384 → 96; unknown
tickdivs are not converted at all).

**'game' (default) — the actual PS1 timing:**

```
us/quarter = round(1e6 × internalTPQ × 256 / (577.8704 × T))
           = round(60e6 × 512 / (577.8704 × T))          [tickdiv 480]
```

Defaults (T=104): 511161 µs/quarter = **117.38 BPM**.

> ⚠️ The task brief and the WORKLOG write this as
> `round(60e6 × 120 × 256 / (577.8704 × T))`. The `60e6` is a typo for `1e6`
> — proof: a quarter note lasts `internalTPQ × 256 / (577.8704 × T)` seconds
> (tempo accumulator at 577.8704 Hz; `delta_time_conv` gives 120 internal
> ticks per quarter at tickdiv 480 — both verified against the byte-identical
> core comparison). For T=104 that is 0.51116 s ⇒ 117.38 BPM. The literal
> 60e6 formula gives a 30.7-second quarter note (≈1.96 BPM) for the default
> tempo, which contradicts the stated goal ("preserves ACTUAL game timing")
> and the game itself. `1e6 × 120 × 256` and `60e6 × 512` are identical
> (120×256/60 = 512).

**'intended' — the inverse of the driver's own SMF tempo conversion**
(`metaevent` case 0x51: `BPM = trunc(60e6/us)`, `tempo_inc = trunc(100×BPM/115)`,
clamped to 255). Inverted:

```
BPM = T × 115 / 100          us/quarter = round(60e6 × 100 / (115 × T))
```

Defaults (T=104): 501672 µs/quarter = **119.60 BPM** — the composer's ~120.
'game' plays the same file at 117.38 BPM because the PS1's 577.8704 Hz grid
cannot hit 120.00 exactly; the composer targeted `round(BPM×100/115)`.

Real-data example — B.KDT (T=102): game 521183 µs = 115.12 BPM, intended
511509 µs = 117.30 BPM. Every SH1 BGM file has exactly one 0x47 (at tick 0 in
track 0), so the first-track tempo map is unambiguous.

Both modes clamp to the SMF SetTempo field's 24-bit maximum (0xFFFFFF µs);
the slowest representable KDT tempo is T=4 (T=2 exceeds it and is clamped —
no real file goes below T=44).

## Output structure

* `MThd`: format 1, `ntrks = kdtTracks + 1`, division = ppq (default tickdiv).
* Track 0 "Tempo Map": name meta, `FF 58 04 04 02 18 08` (**4/4 at tick 0 —
  KDT files carry no meter information, so 4/4 is the documented default**),
  one `FF 51 03` SetTempo at tick 0 from the first 0x47 found across all
  tracks (earliest by tick, then track index; default tempo_inc **104** if a
  file has no 0x47), End of Track.
* Track i+1 "Track i" (i = KDT track index; source filenames are unknown to a
  byte-level API): every event with its delta in full form — no running
  status; each chunk ends with `FF 2F 00` at the 0x7F event's tick.
* 0x47 SetTempo metas stay in the KDT track where they occur (SMF permits
  tempo metas in any track; the tempo-map track carries the first one at 0).

## Loop markers

KDT loops are CCs: `B0 ch 63 14` (start), `B0 ch 63 1E` (end), `B0 ch 06 xx`
(count; 0x7F = infinite — the driver replays the section between the markers).
With `includeLoopMarkers` (default) the export additionally emits
`FF 06` marker metas **"LoopStart"** / **"LoopEnd"** at those ticks, after the
raw CC (same tick). The raw CCs are always emitted verbatim, so nothing is
lost; `includeLoopMarkers: false` drops only the marker metas.

## Validation / malformed-file handling

Clear `Error` for: wrong form, < 16 bytes, tickdiv 0, trackCount 0, size field
beyond EOF, track data beyond EOF, `sizeField < dataStart + Σ trackSizes`,
bad `tempoMode`, `ppq` outside 1..0x7FFF, event data running past a track end
(missing 0x7F marker). Divergence from the driver for corrupt input (the
driver would keep reading into the following track's bytes): the exporter
stops at the track boundary and throws. Extra bytes after a track's 0x7F
marker are ignored (driver does the same). `ppq` can rescue files whose
tickdiv exceeds 0x7FFF (SMF division is 15-bit): pass an explicit in-range
ppq and times are rescaled.

## Tests

```
node tests/node/midiExport.test.mjs        # mandatory suite (tests 1–5)
node tests/node/midiExport.driverCheck.mjs # audit vs the real driver port
```

1. All 40 `PoC/input/SND/*.KDT` export + strict-parse as SMF (chunk structure,
   varints ≤ 4 bytes, no running status, End-of-Track last, no trailing bytes).
2. Round-trip event fidelity vs an **independent** KDT walker (kdt-tool-style
   "running flag" formulation, written from the WORKLOG spec): note-ons
   (count/note/velocity/order/channel), note-offs, CCs, program changes, pitch
   bends, SetTempo values, tempo-map value, 4/4 signature, loop markers —
   for default options, `includeLoopMarkers:false` and `tempoMode:'intended'`.
3. Timing fidelity (UFO, B, T): the absolute tick of **every** event (and each
   track's End-of-Track) equals the independent walk's delta accumulation
   under the chaining rule — this is the test that catches 0x4B-chain bugs.
4. Golden hashes: 40 rows pinned in the test; export runs twice and must be
   byte-identical (deterministic). If the format intentionally changes, update
   the table in one place (`const GOLDEN`).
5. Edge cases: 14 rejection cases, "KDT " 0x50 variant (compared against an
   equivalent KDT1 file), a hand-computed synthetic chaining case, default
   tempo (T=104), ppq rescale (UFO at 240), game vs intended on B.KDT,
   markers off, ArrayBuffer input, input not mutated.

The driver audit additionally proves the export's event stream is identical,
track by track, to what the game actually fires.
