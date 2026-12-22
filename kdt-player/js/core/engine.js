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
  BGM_VAB_SPU_ADDR, BGM_SEQ_VOL, REVERB_DEPTH_GAME, MAIN_VOLUME_GAME,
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
    this._rewinds = [];       // EVERY driver loop-back: {track, time} — the
                              // KDT render uses them for the 2-pass loop render
                              // (t1 = first rewind, t2 = anchor's second)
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

  stop() {
    this.libsd.SdSeqStop(this.slot);
    this.playing = false;
  }

  get status() { return this.libsd.SdGetSeqPlayStatus(this.slot); }

  /** True once the sequence rewound to its loop point (full-track end for
   *  looping KDTs). Detected inside tick(); read-only. */
  get looped() { return this._looped; }

  /** All driver loop-backs so far: [{track, time(seconds)}] (read-only copy). */
  get rewinds() { return this._rewinds; }

  /** Stop advancing without keying anything off (loop render cut: the audio
   *  at the cut is the live driver state — no release is rendered). */
  abort() { this.playing = false; }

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
    {
      const tracks = song0.tracks_0;
      for (let tr = 0; tr < 32; tr++) {
        if (tracks[tr].mf_data_loc_0 < locBefore[tr]) {
          if (!this._looped) this._looped = true;
          this._rewinds.push({ track: tr, time: this._tickTime });
        }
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

/** Standalone-VAB engine (no KDT): replicates the game's AMBIENT sound-bank
 *  path (sd_call.c Sd_VabLoad + the SFX key-on chain Sd_SfxPlay → SdVoKeyOn →
 *  SdUtKeyOnV) for room/cutscene banks like MAP302.VAB. Same driver tick loop
 *  as the BGM path (RCNT2 + midi_vsync every 12 ticks + SdAutoKeyOffCheck) —
 *  with no sequence open, midi_smf_main is a no-op and the SPU render is pure
 *  sustained voices, exactly like the game with an ambient bank keyed.
 *
 *  Key-on set (documented policy, WORKLOG session 7): every audible tone of
 *  the bank (VagAtr.vag != 0 && VagAtr.vol != 0), one voice each, allocated
 *  exactly like SdVoKeyOn (first keyed-off voice, else first free port), note
 *  = the tone's min when its authored range is a single note, else its center
 *  (the sample's root) — pitch/volume/reverb follow the verbatim SdUtKeyOnV
 *  chain. voll = volr = Q7_MULT(127,128) = 127: the Sd_SfxPlay full-volume
 *  path with volumeMin 0 and vol 0 (SD_Call(sfxId) → Sd_SfxPlay(task,0,0));
 *  globalVolumeSe is 128 — the KCET logo's Settings_RestoreDefaults ran before
 *  any retail SFX (agent D finding D1). */
export class AmbientEngine {
  /** @param spuBackend SPU (hardware path) or ModernSpu (modern path) */
  constructor(spuBackend) {
    this.spu = spuBackend;
    this.libspu = new Libspu(this.spu);
    this.libsd = new Libsd(this.libspu);
    this.playing = false;
    this.tick_n = 0;
    this.timer_sync = 0;
    this._tickTime = 0;
    this._events = [];
    this.onEvents = null;
    this.keyed = [];            // [{voice, prog, note}] — for keyOffAll()
    this._keyOnEvents = [];     // vis events queued before play starts
    this._prevAddr = new Int32Array(24);
    this._prevAddrFill = false;
    this.wraps = [];            // [{voice, time}] — SPU voice address wrapped
  }

  /** Game boot + ambient VAB load (Sd_VabLoad state machine equivalent).
   *  @param depth reverb depth the game's loader applies at load
   *  (g_Sd_ReverbDepths[task-170]); null = no depth change (init 20). */
  load(vabBytes, depth = null) {
    // --- SD_Init (sd_call.c:311..) + SD_InitStruct (sd_call.c:326..) ---
    this.libsd.SdInit();
    this.libsd.SdSetTickMode(1);
    this.libsd.SdSetStereo();
    this.libsd.SdSetReservedVoice(24);
    this.libsd.SdSetAutoKeyOffMode(0);
    this.libsd.SdUtSetReverbType(1);
    this.libspu.SpuClearReverbWorkArea(1);
    this.libspu.SpuSetReverb(1);
    this.libspu.SpuSetTransferMode(0);
    this.libsd.SdUtSetReverbDepth(20, 20);
    this.libsd.SdSetMVol(127, 127);

    // --- Sd_VabLoad: header (sticky, ambient slot 2 @ 0x27630) + body ---
    const vabId = this.libsd.SdVabOpenHeadSticky(vabBytes, 2, 0x27630);
    if (vabId < 0) throw new Error('SdVabOpenHeadSticky failed (not a VAB?)');
    const vh = VabHdr.read(vabBytes, 0);
    const vhSize = 0xA20 + vh.ps * 0x200;
    if (this.libsd.SdVabTransBody(vabBytes.subarray(vhSize), vabId) < 0) {
      throw new Error('SdVabTransBody failed');
    }

    // --- AudioLoadState_Reset: the loader's reverb-depth side effect ---
    if (depth !== null && depth !== 20) this.libsd.SdUtSetReverbDepth(depth, depth);
    this._vabId = vabId;
    this.tick_n = 0;
    this.timer_sync = 0;
    this.wraps = [];
    this._prevAddrFill = false;
    return vabId;
  }

  /** Key on the bank's audible tones (see class doc). Returns keyed count. */
  keyOnAudible() {
    const libsd = this.libsd;
    const sdVh = libsd.vab_h[this._vabId].vh_addr_4;
    const voll = (127 * 128) >> 7;   // 127: Q7_MULT(volumeSe 127, globalVolumeSe 128)
    let count = 0;
    let c = 0;                       // running count of non-empty programs (SdVoKeyOn)
    for (let prog = 0; prog < 128 && prog < sdVh.vab_h.ps; prog++) {
      const p = sdVh.vab_prog[prog];
      if (p.tones === 0) { continue; }
      for (let tone = 0; tone < p.tones && tone < 16; tone++) {
        const vag = sdVh.vag_atr[(c * 16) + tone];
        if (vag.vag === 0 || vag.vol === 0) continue;
        // authored note: single-note ranges key their exact game note
        // (the SFX tables key notes inside [min,max]); multi-note ranges
        // (min != max) key the sample root (center) instead.
        const note = (vag.min === vag.max) ? vag.min : vag.center;
        if (note >= 0x80) continue;
        // SdVoKeyOn voice allocation: first keyed-off voice, else free port
        let vc = 0;
        while (libsd._SpuGetKeyStatus(libsd.spu_ch_tbl[vc]) !== 0) {
          if (++vc > 23) { vc = -1; break; }
        }
        if (vc === -1) {
          vc = 0;
          while (libsd.smf_port[vc].stat_16 !== 0) {
            if (++vc > 23) { vc = -1; break; }
          }
        }
        if (vc === -1) break;                    // no voices left
        const r = libsd.SdUtKeyOnV(vc, this._vabId, prog, tone, note, 0, voll, voll);
        if (r !== -1) {
          this.keyed.push({ voice: r, prog, note });
          this._keyOnEvents.push({ t: 'on', vo: r, note, chan: 0x20, vel: 0, volL: 0, volR: 0, time: 0 });
          count++;
        }
      }
      c++;
    }
    return count;
  }

  /** Key everything off (the game's room-stop: SdVoKeyOff chain). */
  keyOffAll() {
    for (const k of this.keyed) {
      this.libsd.SdVoKeyOff((this._vabId << 8) | k.prog, k.note << 8);
    }
    this.playing = false;
  }

  start() { this.playing = true; }
  stop() { this.keyOffAll(); }

  /** One RCNT2 tick: midi_smf_main is a no-op (no sequence open); the
   *  12-tick cadence still runs midi_vsync + SdAutoKeyOffCheck — the game
   *  executes this exact loop with ambient banks keyed. */
  tick() {
    const t = (this.tick_n + 1) * SYSCLK_PER_SEQ_TICK;
    this.spu.sim_time = t;
    this._tickTime = t / MASTER_CLOCK;
    this.libsd.midi_smf_main();
    if (this.timer_sync >= 11) {
      this.libsd.midi_vsync();
      this.libsd.SdAutoKeyOffCheck();
      this.timer_sync = 0;
    }
    this.timer_sync++;
    this.tick_n++;
  }

  nextTickTime() { return (this.tick_n + 1) * SYSCLK_PER_SEQ_TICK; }

  /** Advance to an absolute sysclk time; records SPU voice address wraps
   *  (a voice's current_address only ever decreases at its loop jump). */
  advanceTo(endTime) {
    while (this.nextTickTime() <= endTime && this.playing) this.tick();
    if (this.spu.sim_time < endTime) this.spu.sim_time = endTime;
    this.spu.advanceTo(endTime);
    // wrap detection on the KEYED voices (any voice address decrease)
    if (this.keyed.length) {
      for (const k of this.keyed) {
        const v = this.spu.voices[k.voice];
        if (!v) continue;
        const addr = v.current_address | 0;
        if (this._prevAddrFill && addr < this._prevAddr[k.voice]) {
          this.wraps.push({ voice: k.voice, time: this._tickTime });
        }
        this._prevAddr[k.voice] = addr;
      }
      this._prevAddrFill = true;
    }
    const ev = this._events;
    this._events = [];
    if (ev.length && this.onEvents) this.onEvents(ev);
    return ev;
  }

  /** Events for the visualizer: the key-on set at t=0 (sustained voices). */
  takeKeyOnEvents() {
    const ev = this._keyOnEvents;
    this._keyOnEvents = [];
    return ev;
  }

  releaseOutput() { return this.spu.releaseOutput(); }
  takeOutput() { return this.spu.takeOutput(); }

  /** Render N seconds (harness parity with KdtEngine.renderSeconds). */
  renderSeconds(seconds, onProgress = null) {
    this.start();
    this.keyOnAudible();
    const end = Math.floor(seconds * MASTER_CLOCK);
    let chunkEnd = 0;
    while (chunkEnd < end) {
      chunkEnd = Math.min(chunkEnd + Math.floor(MASTER_CLOCK / 4), end);
      this.advanceTo(chunkEnd);
      if (onProgress) onProgress(chunkEnd / end);
    }
    return this.spu.releaseOutput();
  }

  /** Voice state snapshot for the UI (same fields as KdtEngine). */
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

/** Hardware-accurate standalone-VAB engine. */
export class HwAmbientEngine extends AmbientEngine {
  constructor() { super(new SPU()); }
}

/** Modern standalone-VAB engine. */
export class ModernAmbientEngine extends AmbientEngine {
  constructor() { super(new ModernSpu()); }
}
