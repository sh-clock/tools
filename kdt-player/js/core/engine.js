// engine.js — KDT playback engines.
//
// Hardware-accurate (byte-identical) path: HwEngine = game driver (libsd.js,
// verbatim port of the Silent Hill decompilation) on the SPU emulation
// (spu.js, verbatim swanstation port), replicating the retail game's BGM
// startup sequence and the RCNT2 timeline (577.8704 Hz sequencer ticks,
// midi_vsync every 12 ticks) against 44100 Hz output.
//
// Modern path: ModernEngine = the SAME driver (libsd.js → libspu.js) on
// ModernSpu (js/core/modernSpu.js): identical sequencing, timings and game
// semantics; modern float32 synthesis (cubic interpolation, no PS1 reverb).
//
// Phase convention (documented in WORKLOG): t=0 at SdSeqPlay; sequencer tick n
// occurs at sysclk (n+1)*58624. The absolute phase between the sequencer clock
// and the 44100 Hz sample clock is physically unknowable without full-game
// emulation; every relative timing is exact.
//
// Events (visualization): every note/cc event carries its absolute time in
// seconds (tick-quantized, 577.8704 Hz resolution) — authoritative regardless
// of how the engine is advanced (live, seek skip, offline render).

import { SPU } from './spu.js';
import { ModernSpu } from './modernSpu.js';
import { Libspu } from './libspu.js';
import { Libsd, VabHdr } from './libsd.js';
import { LayerConfig } from './layers.js';
import {
  SYSCLK_PER_SEQ_TICK, SYSCLK_PER_SAMPLE, MASTER_CLOCK,
  BGM_VAB_SPU_ADDR, AMBIENT_VAB_SPU_ADDR, BGM_SEQ_VOL, REVERB_DEPTH_GAME, MAIN_VOLUME_GAME,
  SEQ_PLAY, SEQ_END,
} from './constants.js';

export class KdtEngine {
  /** @param spuBackend SPU (hardware path) or ModernSpu (modern path) */
  constructor(spuBackend) {
    this.spu = spuBackend;
    this.libspu = new Libspu(this.spu);
    this.libsd = new Libsd(this.libspu);
    this.tick_n = 0;
    this.timer_sync = 0;
    this.playing = false;
    this.layerConfig = new LayerConfig(0, 0x7F, false); // game layer model
    this._events = [];        // visualization events (each with .time seconds)
    this.onEvents = null;     // callback(list) after each tick batch
    this._looped = false;     // set at the first loop-back (full-track end)
    // last CC7 value asserted per channel by the layer engine (to avoid
    // spamming the visualization event stream with identical re-assertions)
    this._lastLayerVol = new Int16Array(16).fill(-1);
    this._tickTime = 0;      // seconds — timestamp of the current tick batch
    this._locBefore = null;  // per-track data positions at the last tick

    // visualization hooks (game nullsubs) — timestamps attached per tick
    this.libsd.onNoteOn = (vo, note, chan, volL, volR) => {
      this._events.push({ t: 'on', vo, note, chan: chan & 0xF, vel: 0, volL, volR, time: this._tickTime });
    };
    this.libsd.onKeyOff = (chan, note) => {
      this._events.push({ t: 'off', chan, note, time: this._tickTime });
    };
    this.libsd.onMidiInfo = (type, ch, val) => {
      this._events.push({ t: 'cc', type, ch: ch & 0xF, val, time: this._tickTime });
    };
  }

  /** Full game boot + BGM load, exactly as SD_Init/SD_InitStruct/Sd_KdtLoad do. */
  load(kdtBytes, vabBytes) {
    this._kdtBytes = kdtBytes;
    this._vabBytes = vabBytes;
    // --- SD_Init ---
    this.libsd.SdInit();
    this.libsd.SdSetTickMode(1);
    this.libsd.SdSetStereo();
    this.libsd.SdSetReservedVoice(24);
    // SdStart() — RCNT2 starts (timeline begins at first tick after play)
    // --- SD_InitStruct ---
    this.libsd.SdSetAutoKeyOffMode(0);
    this.libsd.SdUtSetReverbType(1);
    this.libspu.SpuClearReverbWorkArea(1);
    this.libspu.SpuSetReverb(1); // SdUtReverbOn
    this.libspu.SpuSetTransferMode(0);
    this.libsd.SdUtSetReverbDepth(REVERB_DEPTH_GAME, REVERB_DEPTH_GAME);
    this.libsd.SdSetMVol(MAIN_VOLUME_GAME, MAIN_VOLUME_GAME);

    // --- BGM load ---
    const vabId = this.libsd.SdVabOpenHeadSticky(vabBytes, 3, BGM_VAB_SPU_ADDR);
    if (vabId < 0) throw new Error('SdVabOpenHeadSticky failed (not a VAB?)');
    const vh = VabHdr.read(vabBytes, 0);
    const vhSize = 0xA20 + vh.ps * 0x200;
    if (this.libsd.SdVabTransBody(vabBytes.subarray(vhSize), vabId) < 0) {
      throw new Error('SdVabTransBody failed');
    }
    const slot = this.libsd.SdSeqOpen(kdtBytes, 3);
    if (slot < 0) throw new Error('SdSeqOpen failed (not a KDT/SEQ/MThd file?)');
    this.slot = slot;
    this.tick_n = 0;
    this.timer_sync = 0;
    this._lastLayerVol.fill(-1);
    this._looped = false;
    this._locBefore = null;
    return slot;
  }

  play() {
    this.libsd.SdSeqPlay(this.slot, 1, 0);
    this.libsd.SdSeqSetVol(this.slot, BGM_SEQ_VOL, BGM_SEQ_VOL);
    this.playing = true;
  }

  /** Standalone-VAB ambient load (no sequence): the game's Sd_VabLoad path for
   *  AudioType_Ambient (bank 2 at D_800A9FDC[2]) + Sd_SfxPlay full-volume key-ons
   *  (SdUtKeyOnV). `plan` comes from vabplay.vabKeyOnPlan. After this, only the
   *  RCNT2 timeline runs (tick()); the voice state drives everything. */
  loadVab(vabBytes, plan) {
    this._kdtBytes = null;
    this._vabBytes = vabBytes;
    // --- SD_Init + SD_InitStruct (identical to load()) ---
    this.libsd.SdInit();
    this.libsd.SdSetTickMode(1);
    this.libsd.SdSetStereo();
    this.libsd.SdSetReservedVoice(24);
    this.libsd.SdSetAutoKeyOffMode(0);
    this.libsd.SdUtSetReverbType(1);
    this.libspu.SpuClearReverbWorkArea(1);
    this.libspu.SpuSetReverb(1);
    this.libspu.SpuSetTransferMode(0);
    this.libsd.SdUtSetReverbDepth(REVERB_DEPTH_GAME, REVERB_DEPTH_GAME);
    this.libsd.SdSetMVol(MAIN_VOLUME_GAME, MAIN_VOLUME_GAME);
    // --- ambient load: bank 2 at the game's fixed address ---
    const vabId = this.libsd.SdVabOpenHeadSticky(vabBytes, 2, AMBIENT_VAB_SPU_ADDR);
    if (vabId < 0) throw new Error('SdVabOpenHeadSticky failed (not a VAB?)');
    const vh = VabHdr.read(vabBytes, 0);
    const vhSize = 0xA20 + vh.ps * 0x200;
    if (this.libsd.SdVabTransBody(vabBytes.subarray(vhSize), vabId) < 0) {
      throw new Error('SdVabTransBody failed');
    }
    // reverb depth: the ambient task sets it when it differs (sd_call.c)
    if (plan.reverbDepth !== REVERB_DEPTH_GAME) {
      this.libsd.SdUtSetReverbDepth(plan.reverbDepth, plan.reverbDepth);
    }
    // key-ons at t=0 (Sd_SfxPlay full-volume chain: vol arg 0 → 127/127).
    // Viz events mirror the sequence path (smf_io key_on → onNoteOn): each
    // key-on is a note-on at t=0 on display channel 0; the port's actual
    // played note is k.note (clamped center) — same value the SPU sounds.
    for (const k of plan.keyOns) {
      const r = this.libsd.SdUtKeyOnV(k.voice, 2, k.prog, k.tone, k.note, 0, 127, 127);
      if (r !== -1) {
        const p = this.libsd.smf_port[k.voice];
        this._events.push({
          t: 'on', vo: k.voice, note: p.note_6, chan: 0,
          vel: 0, volL: p.l_vol_C, volR: p.r_vol_E, time: 0,
        });
      }
    }
    this.slot = -1;
    this.tick_n = 0;
    this.timer_sync = 0;
    this._lastLayerVol.fill(-1);
    this._looped = false;
    this._locBefore = null;
    this.playing = true;
  }

  stop() {
    if (this.slot === -1) {
      // VAB track (no sequence): release-path key-off of every live port,
      // mirroring SdSeqStop's sound_seq_off semantics for songs.
      for (let vo = 0; vo < 24; vo++) {
        if (this.libsd.smf_port[vo].stat_16 !== 0) this.libsd.SdUtKeyOffV(vo);
      }
      this.playing = false;
      return;
    }
    this.libsd.SdSeqStop(this.slot);
    this.playing = false;
  }

  get status() { return this.libsd.SdGetSeqPlayStatus(this.slot); }

  /** True once the sequence rewound to its loop point (full-track end for
   *  looping KDTs). Detected inside tick(); read-only. */
  get looped() { return this._looped; }

  /** Advance the timeline by one sequencer tick (one RCNT2 interrupt). */
  tick() {
    const t = (this.tick_n + 1) * SYSCLK_PER_SEQ_TICK;
    this.spu.sim_time = t;
    this._tickTime = t / MASTER_CLOCK;   // event timestamps for this batch

    const song0 = this.libsd.smf_song[0];
    if (this._locBefore === null) this._locBefore = song0.tracks_0.map(p => p.mf_data_loc_0);
    const locBefore = this._locBefore;

    this.libsd.midi_smf_main();

    // loop-back detection: the driver rewound ANY track of song 0 to its loop
    // point (KDT loop CCs; covers SMF-mode loop handling too). Some songs park
    // an already-finished track at its post-EOF loop point (T: track 0 rests
    // there) so a single-track check would MISS the loop — check all 32.
    // Nothing else in the driver decreases a track data position.
    if (!this._looped) {
      const tracks = song0.tracks_0;
      for (let tr = 0; tr < 32; tr++) {
        if (tracks[tr].mf_data_loc_0 < locBefore[tr]) { this._looped = true; break; }
      }
    }
    this._locBefore = song0.tracks_0.map(p => p.mf_data_loc_0);

    // Game BGM layer model (sd_call.c Sd_MidiChannelsVolumeSet, steady state):
    // asserted every tick from tick 10 (after the song's own start CC7 events;
    // in-game the layer engine re-asserts every game frame). Layer-0 channels
    // are never overridden (authored CC7). Layer v channels: CC7=127/0.
    // Visualization events are suppressed for these infrastructural writes
    // (they are not song content); the audio path is identical to the C
    // harness, which calls SdSetMidiVol unconditionally every tick.
    const lc = this.layerConfig;
    if (lc.row && !lc.authored && this.tick_n >= 10) {
      const hook = this.libsd.onMidiInfo;
      this.libsd.onMidiInfo = null;
      try {
        for (let ch = 0; ch < 16; ch++) {
          const v = lc.row[ch];
          if (v === 0) continue;
          this.libsd.SdSetMidiVol(0, ch, (lc.mask >> (v - 1)) & 1 ? 127 : 0);
        }
      } finally {
        this.libsd.onMidiInfo = hook;
      }
    }

    if (this.timer_sync >= 11) {
      this.libsd.midi_vsync();
      this.libsd.SdAutoKeyOffCheck();
      this.timer_sync = 0;
    }
    this.timer_sync++;
    this.tick_n++;
  }

  /** sysclk time of the next sequencer tick. */
  nextTickTime() { return (this.tick_n + 1) * SYSCLK_PER_SEQ_TICK; }

  /** Advance the timeline to an absolute sysclk time, firing ticks in order. */
  advanceTo(endTime) {
    while (this.nextTickTime() <= endTime && this.playing) {
      this.tick();
    }
    if (this.spu.sim_time < endTime) this.spu.sim_time = endTime;
    this.spu.advanceTo(endTime);
    const ev = this._events;
    this._events = [];
    if (ev.length && this.onEvents) this.onEvents(ev);
    return ev;
  }

  /** Offline render: returns the whole output so far (Int16 for HW, Float32
   *  for modern), interleaved stereo at 44100 Hz. */
  releaseOutput() { return this.spu.releaseOutput(); }

  /** Streaming: samples rendered since the last take. */
  takeOutput() { return this.spu.takeOutput(); }

  /** Offline render of N seconds (used by the golden comparison harness). */
  renderSeconds(seconds, onProgress = null) {
    const end = Math.floor(seconds * MASTER_CLOCK);
    let chunkEnd = 0;
    while (chunkEnd < end) {
      chunkEnd = Math.min(chunkEnd + Math.floor(MASTER_CLOCK / 4), end);
      this.advanceTo(chunkEnd);
      if (onProgress) onProgress(chunkEnd / end);
      if (!this.playing) break;
    }
    return this.spu.releaseOutput();
  }

  /** Current sequencer tempo (for UI). */
  get tempo() { return this.libsd.SdGetTempo(this.slot); }
  get beat() { return this.libsd.SdGetSeqBeat(this.slot); }

  /** Voice state snapshot for the UI (works for both backends: identical
   *  fields — SPU and ModernSpu share the Voice class). */
  voiceState() {
    const out = [];
    for (let vo = 0; vo < 24; vo++) {
      const p = this.libsd.smf_port[vo];
      const v = this.spu.voices[vo];
      out.push({
        on: p.stat_16 !== 0,
        note: p.note_6,
        chan: p.midi_ch_3 & 0xF,
        prog: p.prog_2,
        env: v.adsr_phase !== 0 ? v.reg_adsr_volume : 0,
        pitch: v.reg_sample_rate,
        lvol: p.l_vol_C, rvol: p.r_vol_E,
      });
    }
    return out;
  }
}

/** Hardware-accurate engine: byte-identical PS1 SPU output. */
export class HwEngine extends KdtEngine {
  constructor() { super(new SPU()); }
}

/** Modern engine: same driver, modern float32 synthesis (see modernSpu.js). */
export class ModernEngine extends KdtEngine {
  constructor() { super(new ModernSpu()); }
}
