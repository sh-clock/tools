// engine.js — Hardware-accurate (byte-identical) KDT playback engine.
// Port of the C reference harness main.c driver: replicates the retail game's BGM
// startup sequence and drives the RCNT2 timeline (577.8704 Hz sequencer ticks,
// midi_vsync every 12 ticks) against the SPU at 44100 Hz.
//
// Phase convention (documented in WORKLOG): t=0 at SdSeqPlay; sequencer tick n
// occurs at sysclk (n+1)*58624. The absolute phase between the sequencer clock and
// the 44100 Hz sample clock is physically unknowable without full-game emulation;
// every relative timing is exact.

import { SPU } from './spu.js';
import { Libspu } from './libspu.js';
import { Libsd, VabHdr } from './libsd.js';
import { LayerConfig } from './layers.js';
import {
  SYSCLK_PER_SEQ_TICK, SYSCLK_PER_SAMPLE, MASTER_CLOCK,
  BGM_VAB_SPU_ADDR, BGM_SEQ_VOL, REVERB_DEPTH_GAME, MAIN_VOLUME_GAME,
  SEQ_PLAY, SEQ_END,
} from './constants.js';

export class HwEngine {
  constructor() {
    this.spu = new SPU();
    this.libspu = new Libspu(this.spu);
    this.libsd = new Libsd(this.libspu);
    this.tick_n = 0;
    this.timer_sync = 0;
    this.playing = false;
    this.layerConfig = new LayerConfig(0, 0x7F, false); // game layer model
    this._events = [];        // visualization events
    this.onEvents = null;     // callback(list) after each tick batch
    // last CC7 value asserted per channel by the layer engine (to avoid
    // spamming the visualization event stream with identical re-assertions)
    this._lastLayerVol = new Int16Array(16).fill(-1);

    // visualization hooks
    this.libsd.onNoteOn = (vo, note, chan, volL, volR) => {
      this._events.push({ t: 'on', vo, note, chan: chan & 0xF, vel: 0, volL, volR });
    };
    this.libsd.onKeyOff = (chan, note) => {
      this._events.push({ t: 'off', chan, note });
    };
    this.libsd.onMidiInfo = (type, ch, val) => {
      this._events.push({ t: 'cc', type, ch: ch & 0xF, val });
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
    return slot;
  }

  play() {
    this.libsd.SdSeqPlay(this.slot, 1, 0);
    this.libsd.SdSeqSetVol(this.slot, BGM_SEQ_VOL, BGM_SEQ_VOL);
    this.playing = true;
  }

  stop() {
    this.libsd.SdSeqStop(this.slot);
    this.playing = false;
  }

  get status() { return this.libsd.SdGetSeqPlayStatus(this.slot); }

  /** Advance the timeline by one sequencer tick (one RCNT2 interrupt). */
  tick() {
    const t = (this.tick_n + 1) * SYSCLK_PER_SEQ_TICK;
    this.spu.sim_time = t;

    this.libsd.midi_smf_main();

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
    this.spu.sim_time = Math.max(this.spu.sim_time, Math.min(endTime, this.spu.sim_time));
    if (this.spu.sim_time < endTime) this.spu.sim_time = endTime;
    this.spu.advanceTo(endTime);
    const ev = this._events;
    this._events = [];
    if (ev.length && this.onEvents) this.onEvents(ev);
    return ev;
  }

  /** Offline render: returns Int16Array interleaved stereo at 44100 Hz. */
  renderSeconds(seconds, onProgress = null) {
    const end = Math.floor(seconds * MASTER_CLOCK);
    // render in 0.25s chunks so progress callbacks and cancellation work
    let chunkEnd = 0;
    while (chunkEnd < end) {
      chunkEnd = Math.min(chunkEnd + Math.floor(MASTER_CLOCK / 4), end);
      this.advanceTo(chunkEnd);
      if (onProgress) onProgress(chunkEnd / end);
      if (!this.playing) break;
    }
    return this.spu.releaseOutput();
  }

  /** Create a fresh engine loaded with the same data (deterministic replay:
   * used for pause/resume/seek — replaying from 0 is bit-identical). */
  restart(layerConfig) {
    const eng = new HwEngine();
    eng.layerConfig = layerConfig || this.layerConfig;
    eng.load(this._kdtBytes, this._vabBytes);
    eng.play();
    return eng;
  }

  /** Current sequencer tempo (for UI). */
  get tempo() { return this.libsd.SdGetTempo(this.slot); }
  get beat() { return this.libsd.SdGetSeqBeat(this.slot); }

  /** Channel state snapshot for the UI. */
  channelState() {
    const out = [];
    for (let ch = 0; ch < 16; ch++) {
      const m = this.libsd.smf_midi[ch];
      out.push({
        prog: m.prog_no_0, vol: m.mvol_3, pan: m.pan_1, express: m.express_5,
        mod: m.mod_2, bend: m.pbend_7, pedal: m.pedal_6,
      });
    }
    return out;
  }

  /** Voice state snapshot for the UI. */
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
