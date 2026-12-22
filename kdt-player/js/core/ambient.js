// ambient.js — standalone (KDT-less) VAB support: the game's AMBIENT sound
// banks (room/cutscene ambience, e.g. MAP302.VAB), played through the exact
// ambient load path (SdVabOpenHeadSticky slot 2 @ 0x27630 + the SFX key-on
// chain). See WORKLOG session 7 for the full evidence trail.
//
// Tables ported from silent-hill-decomp (GPL-3.0):
//   - g_AudioData file rows (src/bodyprog/sound/sd_dat.c +
//     include/bodyprog/sound/audio_data.USA.inc): every AudioType_Ambient
//     file and its task number (row index + 160).
//   - g_Sd_ReverbDepths[36] (sd_dat.c:31-37): applied by the loader
//     (sd_call.c:1313-1321) for tasks 170..204 as
//     Sd_SetReverbDepth(g_Sd_ReverbDepths[task - 170]).
//   - D_800A9FDC[4] SPU base addresses (sd_dat.c:4-17): index 2 (AudioType_
//     Ambient) = 0x27630.

export const AMBIENT_VAB_SPU_ADDR = 0x27630;

// g_Sd_ReverbDepths — VERBATIM (sd_dat.c:31-37).
export const SD_REVERB_DEPTHS = [
  20, 10, 40, 40, 60, 60, 60, 20,
  20, 20, 40, 40, 60, 60, 60, 60,
  40, 20, 20, 60, 60, 120, 20, 10,
  20, 60, 20, 20, 120, 20, 20, 40,
  40, 40, 20, 0,
];

/** Ambient bank files (AudioType_Ambient rows of g_AudioData, tasks 160..204).
 *  task 161/162 (COATION/FIRST) are outside the 170..204 range: the loader
 *  does NOT change the reverb depth for them (init 20 stays) → depth: null. */
export const AMBIENT_FILES = {
  COATION: { task: 161, depth: null },
  FIRST: { task: 162, depth: null },
  MEP000: { task: 170, depth: SD_REVERB_DEPTHS[0] },
  MAP001: { task: 171, depth: SD_REVERB_DEPTHS[1] },
  MEP100: { task: 172, depth: SD_REVERB_DEPTHS[2] },
  MEP101: { task: 173, depth: SD_REVERB_DEPTHS[3] },
  MEP102: { task: 174, depth: SD_REVERB_DEPTHS[4] },
  MEP103: { task: 175, depth: SD_REVERB_DEPTHS[5] },
  MAP105: { task: 176, depth: SD_REVERB_DEPTHS[6] },
  MAP106: { task: 177, depth: SD_REVERB_DEPTHS[7] },
  MAP200: { task: 178, depth: SD_REVERB_DEPTHS[8] },
  MAP201: { task: 179, depth: SD_REVERB_DEPTHS[9] },
  MAP300: { task: 180, depth: SD_REVERB_DEPTHS[10] },
  MAP301: { task: 181, depth: SD_REVERB_DEPTHS[11] },
  MAP302: { task: 182, depth: SD_REVERB_DEPTHS[12] },   // → 60
  MAP303: { task: 183, depth: SD_REVERB_DEPTHS[13] },
  MAP304: { task: 184, depth: SD_REVERB_DEPTHS[14] },
  MAP305: { task: 185, depth: SD_REVERB_DEPTHS[15] },
  MAP306: { task: 186, depth: SD_REVERB_DEPTHS[16] },
  MAP401: { task: 187, depth: SD_REVERB_DEPTHS[17] },
  MAP402: { task: 188, depth: SD_REVERB_DEPTHS[18] },
  MAP403: { task: 189, depth: SD_REVERB_DEPTHS[19] },
  MAP405: { task: 190, depth: SD_REVERB_DEPTHS[20] },
  MAP500: { task: 191, depth: SD_REVERB_DEPTHS[21] },
  MAP501: { task: 192, depth: SD_REVERB_DEPTHS[22] },
  MEP502: { task: 193, depth: SD_REVERB_DEPTHS[23] },
  MAP503: { task: 194, depth: SD_REVERB_DEPTHS[24] },
  MAP600: { task: 195, depth: SD_REVERB_DEPTHS[25] },
  MAP601: { task: 196, depth: SD_REVERB_DEPTHS[26] },
  MAP602: { task: 197, depth: SD_REVERB_DEPTHS[27] },
  MAP603: { task: 198, depth: SD_REVERB_DEPTHS[28] },
  MEP604: { task: 199, depth: SD_REVERB_DEPTHS[29] },
  MAP700: { task: 200, depth: SD_REVERB_DEPTHS[30] },
  MAP701: { task: 201, depth: SD_REVERB_DEPTHS[31] },
  MAP702: { task: 202, depth: SD_REVERB_DEPTHS[32] },
  MAP703: { task: 203, depth: SD_REVERB_DEPTHS[33] },
  MAP001_2: { task: 204, depth: SD_REVERB_DEPTHS[34] },
};

/** Look up an ambient bank by filename ("MAP302.VAB", "map302.vab", …).
 *  Returns {task, depth} or null when the file is not an ambient bank. */
export function lookupAmbient(filename) {
  const base = String(filename).replace(/\\/g, '/').split('/').pop();
  const stem = base.replace(/\.[^.]*$/, '').toUpperCase();
  const hit = AMBIENT_FILES[stem];
  if (!hit) return null;
  return { task: hit.task, depth: hit.depth === undefined ? null : hit.depth };
}
