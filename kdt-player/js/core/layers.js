// layers.js — Game BGM layer model, ported VERBATIM from
// silent-hill-decomp src/bodyprog/sound/sd_dat.c (GPL-3.0):
//   - g_Sd_SongLayerChannels[41][16]: layer (0..7) of each MIDI channel for the
//     song played with channel-set task 0x300+set (SD_TASK_CHANNEL_SET).
//   - Song name -> channel-set row via g_BgmTaskLoad (audio_data.USA.inc order:
//     g_AudioData KDT entries) + g_BgmChannelSetTask (song_control.c), USA version.
//
// Semantics (sd_call.c Sd_MidiChannelsVolumeSet + bgm_update.c Bgm_LayersUpdate):
//   - Layer 0 channels: NEVER volume-overridden by the game; they play at their
//     authored CC7 (default 127). The layer-0 volume instead scales the whole
//     SEQUENCE volume (steady state 40 -> SdSeqSetVol(0,39,39)).
//   - Layer 1..7 channels: driven by the per-frame layer engine to CC7=127
//     (enabled) or CC7=0 (disabled) — overriding any authored CC7. Which layers
//     are enabled is RUNTIME GAME STATE (map events, tension); a standalone
//     player exposes them as toggles (default: all on = "max tension" state).

export const SONG_LAYER_CHANNELS = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 5, 6, 0, 0, 0, 1, 1, 1, 0, 0],
  [0, 2, 2, 2, 0, 4, 3, 6, 6, 5, 6, 1, 1, 1, 0, 0],
  [0, 2, 2, 2, 2, 2, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 2, 2, 2, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 3, 5, 5, 4, 1, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 3, 3, 1, 2, 6, 4, 5, 1, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 3, 3, 4, 5, 6, 6, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 2, 3, 4, 5, 5, 5, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 4, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 3, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 1, 1, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 2, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 3, 4, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 2, 2, 3, 3, 4, 5, 6, 7, 0, 0, 0, 0, 0],
];

// USA-version song name -> channel-set row.
// bgmIdx (g_BgmTaskLoad order): A2=2 B=3 B2=4 C=5 C2=6 D=7 D2=8 E=9 E2=10
// F=11 F2=12 G=13 G2=14 H=15 H2=16 I=17 J=18 J2=19 K=20 K2=21 L=22 M=23 N=24
// O=25 P=26 Q=27 R=28 S=29 T=30 T2=31 U=32 UFO=33 V=34 W2=35 X=36 Y=37 Z=38
// Z2=39 Z3=40 Z4=41 -> g_BgmChannelSetTask[bgmIdx] -> SD_TASK_CHANNEL_SET index.
export const SONG_NAME_TO_SET = {
  A2: 1, B: 2, B2: 3, C: 4, C2: 5, D: 6, D2: 7, E: 8, E2: 9, F: 10, F2: 11,
  G: 12, G2: 13, H: 15, H2: 16, I: 17, J: 18, J2: 19, K: 20, K2: 21, L: 22,
  M: 23, N: 24, O: 25, P: 26, Q: 27, R: 28, S: 29, T: 30, T2: 31, U: 33,
  UFO: 34, V: 35, W2: 36, X: 37, Y: 38, Z: 14, Z2: 39, Z3: 40, Z4: 32,
};

/** Detect the channel-set row for a KDT filename (e.g. "B2.KDT" -> 3).
 * Returns 0 (no layer mapping) for unknown files — they play authored. */
export function detectSongSet(filename) {
  const base = String(filename).replace(/\\/g, '/').split('/').pop();
  const name = base.replace(/\.[^.]*$/, '').toUpperCase();
  const set = SONG_NAME_TO_SET[name];
  return set === undefined ? 0 : set;
}

/** Layer config snapshot for an engine. */
export class LayerConfig {
  /** @param {number} setRow channel-set row 0..40 (0 = no mapping)
   *  @param {number} mask layer enable mask, bit0..6 = layers 1..7
   *  @param {boolean} authored raw authored mode (no overrides) */
  constructor(setRow = 0, mask = 0x7F, authored = false) {
    this.setRow = setRow;
    this.mask = mask;
    this.authored = authored;
    this.row = setRow ? SONG_LAYER_CHANNELS[setRow] : null;
  }
}
