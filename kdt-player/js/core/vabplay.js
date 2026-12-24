// vabplay.js — standalone VAB (no KDT) ambient playback: game-data tables +
// key-on plan, mirroring tests/harness/vab_main.c EXACTLY (same classification,
// same note choice, same volume chain). Byte-parity is enforced by
// tests/node/vabEngine.test.mjs against the C harness goldens.
//
// Game semantics (silent-hill-decomp, sd_call.c / sd_dat.c):
//   - Ambient VABs load into SPU bank 2 (AudioType_Ambient) at D_800A9FDC[2]
//     = 0x27630; the load task (170..204) sets the reverb depth from
//     g_Sd_ReverbDepths[task-170] (table below, matched by file stem; files
//     outside the range and unknown files keep the boot depth 20).
//   - Triggering goes through Sd_SfxPlay's full-volume path (vol arg 0):
//     SdUtKeyOnV(voice, 2, prog, tone, note, 0, 127, 127).
//   - One-shot vs infinite sustain is encoded in the VAG block flags
//     (0x04 = loop start; 0x01 = loop end; 0x02 = keep sounding) — the SPU
//     honors them; loop_addr = sample start (libsd key-on).
//
// Modes:
//   room — key on ONLY tones whose VAG loops forever (the drones a room
//          leaves running; e.g. MAP302.VAB: VAG 12 via p0/t4 — the very tone
//          the room's Sfx_Unk1523 script triggers — plus VAG 9 via p0/t12).
//          Falls back to `bank` when the file has no looping VAGs.
//   bank — every non-empty audible (vol>0) tone in bank order; voices 0..23,
//          extras dropped exactly as the game drops them.

import { VabHdr } from './libsd.js';
import { AMBIENT_VAB_SPU_ADDR } from './constants.js';

export { AMBIENT_VAB_SPU_ADDR };

/** g_Sd_ReverbDepths[task-170] keyed by file stem (sd_dat.c + song_control.c
 *  g_AmbienceTaskLoad + audio_data.*.inc). FIRST/COATION load outside the
 *  170..204 range → keep the boot depth 20. */
const AMBIENT_REVERB = {
  MEP000: 20, MAP001: 10, MEP100: 40, MEP101: 40, MEP102: 60, MEP103: 60,
  MAP105: 60, MAP106: 20, MAP200: 20, MAP201: 20, MAP300: 40, MAP301: 40,
  MAP302: 60, MAP303: 60, MAP304: 60, MAP305: 60, MAP306: 40, MAP401: 20,
  MAP402: 20, MAP403: 60, MAP405: 60, MAP500: 20, MAP501: 120, MEP502: 10,
  MAP503: 20, MAP600: 60, MAP601: 20, MAP602: 20, MAP603: 120, MEP604: 20,
  MAP700: 20, MAP701: 40, MAP702: 40, MAP703: 40, MAP001_2: 20,
  FIRST: 20, COATION: 20,
};

export function ambientReverbDepth(name) {
  const stem = (name || '').replace(/\.[^.]*$/, '').toUpperCase();
  return AMBIENT_REVERB[stem] ?? 20;
}

/** Does the VAG at body[offset] (nbytes long) loop forever once keyed on?
 *  (vab_main.c vag_loops — SPU-ADPCM flag semantics; the FIRST block with
 *  flag&1 decides: with bit1 set the voice keeps sounding (infinite audible
 *  loop), without it the SPU force-offs the voice (one-shot).) */
function vagLoops(body, offset, nbytes) {
  const nblk = (nbytes / 16) | 0;
  for (let b = 0; b < nblk; b++) {
    const flags = body[offset + b * 16 + 1] & 7;
    if (flags & 1) return (flags & 2) !== 0;
  }
  return false;
}

/** Build the key-on plan for a VAB file.
 *  @returns {{ keyOns: {voice, prog, tone, vag, note, looping}[],
 *              reverbDepth: number, mode: 'room'|'bank', vagInfo: object[] }} */
export function vabKeyOnPlan(vabBytes, name, mode = 'room') {
  const vh = VabHdr.read(vabBytes, 0);
  const ps = vh.ps, vs = vh.vs;
  const vhSize = 0xA20 + ps * 0x200;
  const dv = new DataView(vabBytes.buffer, vabBytes.byteOffset);
  const sizesOff = 0x820 + ps * 0x200;
  const body = vabBytes.subarray(vhSize);

  // classify VAGs 1..vs (offsets in the body + loop flag + pass length)
  const vagOff = new Array(vs + 2).fill(0);
  const vagLoop = new Array(vs + 2).fill(false);
  const vagPass = new Array(vs + 2).fill(0);
  let off = 0;
  for (let i = 1; i <= vs; i++) {
    const nbytes = dv.getUint16(sizesOff + (i - 1) * 2, true) * 8;
    vagOff[i] = off;
    if (off + nbytes <= body.length) {
      vagLoop[i] = vagLoops(body, off, nbytes);
      if (vagLoop[i]) vagPass[i] = vagPassInfo(vabBytes, vhSize, off, nbytes).passSeconds;
    }
    off += nbytes;
  }

  const collect = (loopOnly) => {
    const list = [];
    for (let prog = 0; prog < 16; prog++) {
      const ptones = vabBytes[0x20 + prog * 16];
      if (ptones === 0) continue;
      for (let tone = 0; tone < 16; tone++) {
        const o = 0x820 + (prog * 16 + tone) * 32;
        const vag = vabBytes[o + 22] | (vabBytes[o + 23] << 8);
        const vol = vabBytes[o + 2];
        if (vag === 0 || vol === 0 || vag > vs) continue;
        if (loopOnly && !vagLoop[vag]) continue;
        const center = vabBytes[o + 4], mn = vabBytes[o + 6], mx = vabBytes[o + 7];
        const note = center < mn ? mn : (center > mx ? mx : center);
        list.push({ prog, tone, vag, note, looping: vagLoop[vag] });
      }
    }
    return list;
  };

  let list = collect(mode === 'room');
  let usedMode = mode;
  if (!list.length && mode === 'room') { list = collect(false); usedMode = 'bank'; }

  // voice assignment: sequential 0..23, extras dropped (game drop semantics)
  const keyOns = list.slice(0, 24).map((k, i) => ({ ...k, voice: i }));
  const dropped = list.length - keyOns.length;

  return {
    keyOns,
    dropped,
    reverbDepth: ambientReverbDepth(name),
    mode: usedMode,
    vagInfo: vagOff.map((o, i) => ({ offset: o, looping: vagLoop[i] || false, passSeconds: vagPass[i] || 0 })),
  };
}

/** After key-ons, compute the loop-OFF key-off time per keyed voice:
 *  the moment the voice has played its intro + ONE full pass of its loop
 *  region (player policy for non-looping playback of a looping VAG; the
 *  game itself never stops room drones except hard cuts on room change).
 *  Requires the live engine (to read the actual SPU pitch register). */
export function vabLoopOffTimes(engine, plan) {
  const out = [];
  for (const k of plan.keyOns) {
    if (!k.looping) continue;
    const info = plan.vagInfo[k.vag];
    if (!info) continue;
    const pitch = engine.spu.voices[k.voice].reg_sample_rate;
    if (!pitch) continue;
    // loop boundaries in ADPCM samples come from the flag scan (below);
    // the times are quantized to 1/30 s steps by the renderer at issue time.
    out.push({ voice: k.voice, seconds: info.passSeconds * 4096 / pitch });
  }
  return out;
}

/** Scan a looping VAG's flag stream for intro + loop-region lengths (in ADPCM
 *  samples → seconds at pitch 4096; the actual key-off time scales by the
 *  voice's real pitch register). */
function vagPassInfo(vabBytes, vhSize, offset, nbytes) {
  const body = vabBytes.subarray(vhSize);
  const nblk = (nbytes / 16) | 0;
  let loopStart = -1, end = nblk;
  for (let b = 0; b < nblk; b++) {
    const flags = body[offset + b * 16 + 1] & 7;
    if (flags & 4) loopStart = b;         // loop start marker
    if (flags & 1) { end = b + 1; break; } // first loop end
  }
  if (loopStart < 0) loopStart = 0;
  const intro = loopStart * 28;
  const loopRegion = (end - loopStart) * 28;
  return { intro, loopRegion, passSeconds: (intro + loopRegion) / 44100 };
}
