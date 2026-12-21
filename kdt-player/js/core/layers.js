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
// Derivation (VERIFIED against the decomp sources, session-4 audit):
//   song -> bgmIdx via g_BgmTaskLoad (song_control.c; NOTE the table is NOT
//   alphabetical: bgmIdx 15 loads H2 (task 46), 38 loads H (task 45), 41 loads
//   UFO (task 63) — tasks map to files via g_AudioData[54 + task],
//   audio_data.USA.inc: 32=A2 33=B 34=B2 35=C 36=C2 37=D 38=D2 39=E 40=E2
//   41=F 42=F2 43=G 44=G2 45=H 46=H2 47=I 48=J 49=J2 50=K 51=K2 52=L 53=M
//   54=N 55=O 56=P 57=Q 58=R 59=S 60=T 61=T2 62=U 63=UFO 64=V 65=W2 66=X
//   67=Y 68=Z 69=Z2 70=Z3 71=Z4)
//   then bgmIdx -> SD_TASK_CHANNEL_SET index via g_BgmChannelSetTask
//   (song_control.c). The net result: set == ALPHABETICAL POSITION of the
//   song (A2=1, B=2, B2=3, C=4, ... H=14, H2=15, ... Z4=40).
export const SONG_NAME_TO_SET = {
  A2: 1, B: 2, B2: 3, C: 4, C2: 5, D: 6, D2: 7, E: 8, E2: 9, F: 10, F2: 11,
  G: 12, G2: 13, H: 14, H2: 15, I: 16, J: 17, J2: 18, K: 19, K2: 20, L: 21,
  M: 22, N: 23, O: 24, P: 25, Q: 26, R: 27, S: 28, T: 29, T2: 30, U: 31,
  UFO: 32, V: 33, W2: 34, X: 35, Y: 36, Z: 37, Z2: 38, Z3: 39, Z4: 40,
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
