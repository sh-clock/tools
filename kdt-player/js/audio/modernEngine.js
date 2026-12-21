// modernEngine.js — "Modern" playback: same sequencer (libsd port, same event
// timing), but voices rendered through the WebAudio graph instead of the SPU:
// AudioBufferSourceNode samples, gain envelopes, StereoPanner, procedural
// convolution reverb. Not byte-identical (that's the HW mode) but musically
// faithful — every note, envelope shape, pan and volume comes from the same
// driver logic and VAB data.

import { Libspu } from '../core/libspu.js';
import { Libsd } from '../core/libsd.js';
import {
  SYSCLK_PER_SEQ_TICK, MASTER_CLOCK,
  BGM_VAB_SPU_ADDR, BGM_SEQ_VOL, REVERB_DEPTH_GAME, MAIN_VOLUME_GAME,
} from '../core/constants.js';

// ADSR rate table (same semantics as the SPU — used to derive envelope times)
function adsrStepTicks(rate, decreasing) {
  if (rate < 48) {
    const step = decreasing ? ((-8 + (rate & 3)) << (11 - (rate >> 2))) : (7 - (rate & 3)) << (11 - (rate >> 2));
    return { step, ticks: 1 };
  }
  const step = decreasing ? (-8 + (rate & 3)) : (7 - (rate & 3));
  return { step, ticks: 1 << ((rate >> 2) - 11) };
}

export class ModernVoice {
  constructor(engine, ctx, dest, reverbSend) {
    this.engine = engine;
    this.ctx = ctx;
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    this.panner = ctx.createStereoPanner();
    this.gain.connect(this.panner);
    this.panner.connect(dest);
    this.reverbGain = ctx.createGain();
    this.panner.connect(this.reverbGain);
    this.reverbGain.connect(reverbSend);
    this.source = null;
    this.active = false;
  }

  keyOn(sampleBuffer, pitchReg, volL, volR, adsr1, adsr2, when) {
    const ctx = this.ctx;
    if (this.source) { try { this.source.stop(when); } catch (e) {} this.source.disconnect(); }

    const src = ctx.createBufferSource();
    src.buffer = sampleBuffer;
    src.playbackRate.value = Math.max(0.002, pitchReg / 4096);
    if (sampleBuffer.loopEnd > 0) { src.loop = true; src.loopStart = sampleBuffer.loopStart; src.loopEnd = sampleBuffer.loopEnd; }
    src.connect(this.gain);
    this.source = src;

    // pan from the driver's integer l/r volumes (same ratio, float domain)
    const total = volL + volR;
    this.panner.pan.setValueAtTime(total > 0 ? Math.max(-1, Math.min(1, (volR - volL) / total)) : 0, when);
    const peak = Math.max(volL, volR) / 16384; // driver max vol 0x3FFF
    this._peak = peak || 0.0001;

    // envelope from ADSR registers (same rates as SPU, float shapes)
    const g = this.gain.gain;
    g.cancelScheduledValues(when);
    g.setValueAtTime(0.0001, when);

    const AR = (adsr1 >> 8) & 0x7F, AExp = (adsr1 >> 15) & 1;
    const DR = (adsr1 >> 4) & 0xF, SL = adsr1 & 0xF;
    const RR = adsr2 & 0x1F, RExp = (adsr2 >> 5) & 1;
    const SR = (adsr2 >> 6) & 0x7F, SDir = (adsr2 >> 14) & 1, SExp = (adsr2 >> 15) & 1;

    const aEnv = adsrStepTicks(AR, false);
    const aTime = Math.max(1 / 44100, (Math.abs(aEnv.step) ? 32767 / aEnv.step : 0.001) * aEnv.ticks / 44100);
    const sustainLevel = Math.min(1, ((SL + 1) * 0x800) / 32767);
    const dEnv = adsrStepTicks(DR << 2, true);
    const dTime = Math.max(0.001, ((32767 * (1 - sustainLevel)) / Math.abs(dEnv.step)) * dEnv.ticks / 44100);
    const rEnv = adsrStepTicks(RR << 2, true);
    const rTime = Math.max(0.01, ((32767 * 0.001 + 1) / Math.abs(rEnv.step)) * rEnv.ticks / 44100);

    // Attack: exponential shapes sound like the SPU's exp attack; linear otherwise
    if (AExp) g.exponentialRampToValueAtTime(Math.max(0.0002, this._peak), when + aTime);
    else g.linearRampToValueAtTime(this._peak, when + aTime);
    // Decay to sustain
    if (SDir) { // sustain direction: decrease → decay to sustain level
      if (SExp) g.setTargetAtTime(Math.max(0.0002, this._peak * sustainLevel), when + aTime, dTime / 4);
      else g.linearRampToValueAtTime(Math.max(0.0002, this._peak * sustainLevel), when + aTime + dTime);
    } else {
      // increasing sustain — hold at peak (closest musical approximation)
    }
    this._releaseTime = RExp ? Math.max(0.02, rTime * 2) : rTime;
    this.active = true;
    src.start(when);
    this._startedAt = when;
  }

  attachVibrato(freqHz, depthCents, when) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = Math.max(0.1, Math.min(20, freqHz));
    const g = ctx.createGain();
    g.gain.value = depthCents;
    osc.connect(g);
    g.connect(this.source ? this.source.detune : this.gain.gain);
    osc.start(when);
    this._vibrato = { osc, g };
  }

  keyOff(when) {
    if (!this.active) return;
    if (this._vibrato) {
      try { this._vibrato.osc.stop(when + this._releaseTime + 0.05); } catch (e) {}
      this._vibrato = null;
    }
    const g = this.gain.gain;
    g.cancelScheduledValues(when);
    g.setValueAtTime(Math.max(g.value, 0.0002), when);
    g.exponentialRampToValueAtTime(0.0001, when + this._releaseTime);
    try { if (this.source) this.source.stop(when + this._releaseTime + 0.02); } catch (e) {}
    this.active = false;
  }

  updateVolumes(volL, volR, when) {
    const total = volL + volR;
    if (total > 0) {
      this.panner.pan.setTargetAtTime(Math.max(-1, Math.min(1, (volR - volL) / total)), when, 0.01);
      const peak = Math.max(volL, volR) / 16384;
      // rescale the envelope proportionally (relative volume change)
      const cur = this.gain.gain.value;
      const rel = this._peak ? cur / this._peak : 1;
      this._peak = Math.max(peak, 0.0001);
      this.gain.gain.setTargetAtTime(this._peak * rel, when, 0.01);
    }
  }

  setReverbSend(amount, when) {
    this.reverbGain.gain.setTargetAtTime(amount, when, 0.02);
  }

  stopNow() {
    if (this._vibrato) { try { this._vibrato.osc.stop(); } catch (e) {} this._vibrato = null; }
    if (this.source) { try { this.source.stop(); } catch (e) {} }
    this.active = false;
  }
}

export class ModernEngine {
  constructor(audioContext, { reverb = true } = {}) {
    this.ctx = audioContext;
    this.libsd = null;
    this.vab = null;
    this.samples = new Map(); // vagIndex -> AudioBuffer
    this.playing = false;

    this.master = this.ctx.createGain();
    this.master.gain.value = 1.0;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.master.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);

    // procedural small-room reverb IR (exponentially decaying noise)
    this.convolver = this.ctx.createConvolver();
    this.convolver.buffer = this._makeImpulse(0.55, 2.2);
    this.reverbReturn = this.ctx.createGain();
    this.reverbReturn.gain.value = REVERB_DEPTH_GAME / 127 * 0.9;
    this.reverbSend = this.ctx.createGain();
    this.reverbSend.gain.value = 1;
    this.reverbSend.connect(this.convolver);
    this.convolver.connect(this.reverbReturn);
    this.reverbReturn.connect(this.master);
    this.reverbEnabled = reverb;

    this.voices = Array.from({ length: 24 }, () =>
      new ModernVoice(this, this.ctx, this.master, this.reverbEnabled ? this.reverbSend : this.reverbReturn));

    this._events = [];
    this.tick_n = 0;
    this.timer_sync = 0;
    this.slot = 0;
    this._t0 = 0; // ctx time of tick 0
  }

  _makeImpulse(seconds, decay) {
    const rate = this.ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const buf = this.ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      let seed = c === 0 ? 12345 : 67890;
      for (let i = 0; i < len; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF;
        const noise = (seed / 0x3FFFFFFF) - 1;
        d[i] = noise * Math.pow(1 - i / len, decay);
      }
    }
    return buf;
  }

  /** Decode a VAG to an AudioBuffer (SPU-exact ADPCM decode, float samples). */
  _decodeVag(vabBytes, vhSize, vbStartAddr, vagOffsetBytes, vagSizeBytes) {
    // reuse a standalone decoder ported from the SPU (same tables)
    const data = vabBytes.subarray(vhSize + vagOffsetBytes, vhSize + vagOffsetBytes + vagSizeBytes);
    const nBlocks = data.length >> 4;
    if (nBlocks <= 0) return null;
    const out = new Float32Array(nBlocks * 28);
    let last0 = 0, last1 = 0;
    const FPOS = [0, 60, 115, 98, 122], FNEG = [0, 0, -52, -55, -60];
    let loopStart = -1, loopEnd = -1, loopRepeat = false, blocks = 0;
    for (let b = 0; b < nBlocks; b++) {
      const base = b * 16;
      let shift = data[base] & 0x0F; if (shift > 12) shift = 9;
      let filter = (data[base] >> 4) & 7; if (filter > 4) filter = 4;
      const flags = data[base + 1];
      if (flags & 4) loopStart = b;
      const fp = FPOS[filter], fn = FNEG[filter];
      for (let i = 0; i < 28; i++) {
        const nib = (data[base + 2 + (i >> 1)] >> ((i & 1) * 4)) & 0x0F;
        let s = (((nib << 12) << 16) >> 16) >> shift;
        s += (last0 * fp) >> 6;
        s += (last1 * fn) >> 6;
        last1 = last0;
        s = s < -0x8000 ? -0x8000 : s > 0x7FFF ? 0x7FFF : s;
        last0 = s;
        out[b * 28 + i] = s / 32768;
      }
      blocks = b + 1;
      if (flags & 1) { loopEnd = b; loopRepeat = (flags & 2) !== 0; break; }
    }
    const frames = blocks * 28;
    const buf = this.ctx.createBuffer(1, frames, 44100);
    buf.getChannelData(0).set(out.subarray(0, frames));
    if (loopEnd >= 0 && loopRepeat && loopStart >= 0) {
      buf.loopStart = loopStart * 28;
      buf.loopEnd = frames;
    }
    return buf;
  }

  load(kdtBytes, vabBytes) {
    // A "recording" libspu that ignores SPU writes; we intercept at the libsd level.
    const fakeSpu = {
      writeRam() {}, setKeyOn() {}, setKeyOff() {}, writeVoiceReg() {}, readVoiceReg() { return 0; },
      writeMainVolume() {}, writeReverbReg() {}, setReverbWorkAreaBase() {},
      getKeyStatus: () => 0, // SPU_OFF — every voice looks free
      reverb_regs: { vLOUT: 0, vROUT: 0, mBASE: 0, rev: new Uint16Array(32) },
      cnt_reverb_master_enable: 0,
      reverb_on_register: 0,
      voices: Array.from({ length: 24 }, () => ({ adsr_phase: 0, reg_adsr_volume: 0 })),
      ram: new Uint8Array(0x80000),
      cnt_irq9_enable: 0,
      noise_mode_register: 0,
      pitch_modulation_enable_register: 0,
      samples_emitted: 0,
      sim_time: 0,
      advanceTo() {}, releaseOutput() { return new Int16Array(0); }, takeOutput() { return new Int16Array(0); },
      endx_register: 0,
    };
    this.libspu = new Libspu(fakeSpu);
    this.libsd = new Libsd(this.libspu);
    this.vab = vabBytes;
    this.samples.clear();

    // boot sequence (same as HW engine)
    this.libsd.SdInit();
    this.libsd.SdSetTickMode(1);
    this.libsd.SdSetStereo();
    this.libsd.SdSetReservedVoice(24);
    this.libsd.SdSetAutoKeyOffMode(0);
    this.libsd.SdUtSetReverbType(1);
    this.libspu.SpuClearReverbWorkArea(1);
    this.libsd.SdUtReverbOn();
    this.libsd.SdUtSetReverbDepth(REVERB_DEPTH_GAME, REVERB_DEPTH_GAME);
    this.libsd.SdSetMVol(MAIN_VOLUME_GAME, MAIN_VOLUME_GAME);

    const vabId = this.libsd.SdVabOpenHeadSticky(vabBytes, 3, BGM_VAB_SPU_ADDR);
    if (vabId < 0) throw new Error('SdVabOpenHeadSticky failed');
    const vh = this.libsd.vab_h[3].vh_addr_4;
    const vhSize = 0xA20 + vh.vab_h.ps * 0x200;
    this._vhSize = vhSize;
    const dv = new DataView(vabBytes.buffer, vabBytes.byteOffset + 0x820 + vh.vab_h.ps * 0x200);
    this._vagTable = dv;
    this._vabId = vabId;
    if (this.libsd.SdVabTransBody(vabBytes.subarray(vhSize), vabId) < 0) throw new Error('SdVabTransBody failed');

    this.slot = this.libsd.SdSeqOpen(kdtBytes, 3);
    if (this.slot < 0) throw new Error('SdSeqOpen failed');
    this.tick_n = 0;
    this.timer_sync = 0;

    // intercept the events we need for WebAudio (via the game nullsub hooks +
    // direct key interception through libsd methods)
    this._installHooks();
    return this.slot;
  }

  _installHooks() {
    const libsd = this.libsd;
    const self = this;
    // key_on / key_off interception: wrap the Libsd methods
    const origKeyOn = libsd.key_on.bind(libsd);
    libsd.key_on = (chan, c1, c2) => {
      origKeyOn(chan, c1, c2);
      self._events.push({ type: 'kon', chan, note: c1, vel: c2 });
    };
    const origKeyOff = libsd.key_off.bind(libsd);
    libsd.key_off = (chan, c1, c2) => {
      origKeyOff(chan, c1, c2);
      self._events.push({ type: 'koff', chan, note: c1 });
    };
    libsd.onMidiInfo = (type, ch, val) => {
      self._events.push({ type: 'cc', info: type, ch: ch & 0xF, val });
    };
  }

  _vagAudioBuffer(vagIndex1) {
    if (this.samples.has(vagIndex1)) return this.samples.get(vagIndex1);
    const vh = this.libsd.vab_h[this._vabId].vh_addr_4;
    const vs = vh.vab_h.vs;
    if (vagIndex1 <= 0 || vagIndex1 > vs) return null;
    let off = 0;
    for (let i = 0; i < vagIndex1 - 1; i++) off += this._vagTable.getUint16(i * 2, true) * 8;
    const size = this._vagTable.getUint16((vagIndex1 - 1) * 2, true) * 8;
    let buf = null;
    try { buf = this._decodeVag(this.vab, this._vhSize, 0, off, size); } catch (e) { buf = null; }
    this.samples.set(vagIndex1, buf);
    return buf;
  }

  play() {
    this.libsd.SdSeqPlay(this.slot, 1, 0);
    this.libsd.SdSeqSetVol(this.slot, BGM_SEQ_VOL, BGM_SEQ_VOL);
    this.playing = true;
    this._t0 = this.ctx.currentTime + 0.15;
  }

  /** Process sequencer ticks up to ctx time `when` (absolute ctx seconds). */
  advanceToCtx(when) {
    if (!this.playing) return;
    const tickDur = SYSCLK_PER_SEQ_TICK / MASTER_CLOCK;
    const elapsed = when - this._t0;
    const targetTick = Math.floor(elapsed / tickDur);
    while (this.tick_n < targetTick) {
      this._tick();
    }
  }

  _tick() {
    const when = this._t0 + (this.tick_n + 1) * (SYSCLK_PER_SEQ_TICK / MASTER_CLOCK);
    this._events.length = 0;
    this.libsd.midi_smf_main();

    if (this.tick_n === 10 && this.layerVolumes) {
      for (let ch = 0; ch < 16; ch++) this.libsd.SdSetMidiVol(0, ch, this.layerVolumes[ch]);
    }

    if (this.timer_sync >= 11) {
      this.libsd.midi_vsync();
      this.timer_sync = 0;
    }
    this.timer_sync++;
    this.tick_n++;

    // convert captured events to WebAudio actions at time `when`
    for (const ev of this._events) {
      if (ev.type === 'kon') {
        this._modernKeyOn(ev.chan, ev.note, ev.vel, when);
      } else if (ev.type === 'koff') {
        this._modernKeyOff(ev.chan, ev.note, when);
      }
    }
    // live volume updates from midi_vsync (tremolo/vol changes) every envelope tick
    if (this.timer_sync === 1) this._updateVoiceVolumes(when);
  }

  _modernKeyOn(chan, note, vel, when) {
    // replicate the driver's tone selection to know WHICH sample/pitch to play
    const libsd = this.libsd;
    const midi = libsd.smf_midi[chan];
    const progNo = midi.prog_no_0;
    const vabId = midi.bank_change_5A > 16 ? libsd.smf_song[chan >> 4].sd_seq_vab_id_508 : midi.bank_change_5A;
    const vab0 = libsd.vab_h[vabId].vh_addr_4;
    let sp28 = 0;
    for (let i = 0; i < progNo; i++) if (vab0.vab_prog[i].tones !== 0) sp28++;
    const prog = vab0.vab_prog[progNo];
    for (let tone = 0; tone < prog.tones; tone++) {
      const atr = vab0.vag_atr[(sp28 * 16) + tone];
      if (atr.vag === 0 || note < atr.min || atr.max < note) continue;
      const buf = this._vagAudioBuffer(atr.vag);
      if (!buf) continue;

      // find a free modern voice (same allocation order as the driver: first free)
      let mv = null;
      for (const v of this.voices) { if (!v.active) { mv = v; break; } }
      if (!mv) { // steal the oldest
        mv = this.voices.reduce((a, b) => (a._startedAt || 0) <= (b._startedAt || 0) ? a : b);
        mv.stopNow();
      }

      // pitch: same Note2Pitch math as the driver
      const port = null; // driver port state is not needed for pitch of a fresh note
      const bend = 0x40;
      let pitchSemi = note; // base note
      const shift = atr.shift; // 1/128 semitone units
      const pitchReg = libsd.Note2Pitch((note << 7) >> 7, 0, atr.center, shift);
      // Note2Pitch(note, 0, center, shift) gives the SPU pitch for the plain note

      // volumes: run the driver's volume_calc on a scratch port
      const scratch = this._scratchPort();
      scratch.midi_ch_3 = chan;
      scratch.note_6 = note;
      scratch.pvol_10 = prog.mvol;
      scratch.ppan_12 = prog.mpan;
      scratch.tvol_11 = atr.vol;
      scratch.tpan_13 = atr.pan;
      scratch.velo_1A = vel;
      libsd.volume_calc(scratch, midi);
      const volL = (scratch.l_vol_C * BGM_SEQ_VOL) >> 7;
      const volR = (scratch.r_vol_E * BGM_SEQ_VOL) >> 7;

      mv.keyOn(buf, pitchReg, volL, volR, atr.adsr1, atr.adsr2, when);
      mv._libsdNote = { chan, note };
      scratch.bend_max_1C = atr.pbmax;
      scratch.bend_min_1D = atr.pbmin;
      mv._scratch = scratch;
      // vibrato LFO (modern approximation of the driver's vib_calc):
      // vibc sweeps 0..127 and back, advancing vibcad per 48.156 Hz envelope tick.
      if (midi.vibdm_3E > 0 && midi.vibcad_3B > 0) {
        const freq = 48.156 * midi.vibcad_3B / 64;
        const depthCents = Math.min(200, midi.vibdm_3E * 100 / 128);
        mv.attachVibrato(freq, depthCents, when);
      }
      const send = midi.rev_depth_24 === 0 ? ((atr.mode & 4) ? 0.35 : 0)
        : midi.rev_depth_24 === 1 ? 0 : 0.35;
      mv.setReverbSend(send, when);
      return; // driver plays every matching tone; SH1 VABs have 1 tone per range
    }
  }

  _scratchPort() {
    if (!this._scratchPool) this._scratchPool = [];
    return this._scratchPool.pop() || { midi_ch_3: 0, note_6: 0, pvol_10: 0, ppan_12: 64, tvol_11: 0, tpan_13: 64, velo_1A: 0, pan_14: 64, l_vol_C: 0, r_vol_E: 0, note_wk_8: 0, vib_data_2E: 0, vibdm_26: 0, rdms_43: 0, pbend_wk_4E: 0, vc_0: 0, center_1E: 60, shift_1F: 0, bend_max_1C: 0, bend_min_1D: 0 };
  }

  _modernKeyOff(chan, note, when) {
    for (const v of this.voices) {
      if (v.active && v._libsdNote && v._libsdNote.chan === chan && v._libsdNote.note === note) {
        v.keyOff(when);
      }
    }
  }

  _updateVoiceVolumes(when) {
    const libsd = this.libsd;
    for (const v of this.voices) {
      if (!v.active || !v._libsdNote) continue;
      // recompute live volume like midi_vsync's tremolo path would
      const p = v._scratch;
      const midi = libsd.smf_midi[p.midi_ch_3];
      libsd.volume_calc(p, midi);
      const volL = (p.l_vol_C * BGM_SEQ_VOL) >> 7;
      const volR = (p.r_vol_E * BGM_SEQ_VOL) >> 7;
      v.updateVolumes(volL, volR, when);
      // pitch bend → detune (driver units: 1/128 semitone)
      const midi2 = libsd.smf_midi[p.midi_ch_3];
      const bend = libsd.pitch_bend_calc(p, midi2.pbend_7);
      if (v.source && v._lastBend !== bend) {
        v.source.detune.setTargetAtTime(bend * 100 / 128, when, 0.01);
        v._lastBend = bend;
      }
    }
  }

  stop() {
    this.playing = false;
    for (const v of this.voices) v.stopNow();
    if (this._advanceTimer) { clearInterval(this._advanceTimer); this._advanceTimer = null; }
  }

  /** Real pause: suspend the shared AudioContext — the clock freezes, so the
   * sequencer stops advancing and scheduled audio halts; resume continues it. */
  async pause() {
    if (this.ctx.state === 'running') await this.ctx.suspend();
  }
  async unpause() {
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }
  get positionSeconds() {
    return Math.max(0, this.ctx.currentTime - this._t0);
  }

  get status() { return this.libsd ? this.libsd.SdGetSeqPlayStatus(this.slot) : 0; }
  get tempo() { return this.libsd ? this.libsd.SdGetTempo(this.slot) : 104; }

  channelState() {
    if (!this.libsd) return [];
    const out = [];
    for (let ch = 0; ch < 16; ch++) {
      const m = this.libsd.smf_midi[ch];
      out.push({ prog: m.prog_no_0, vol: m.mvol_3, pan: m.pan_1, express: m.express_5, mod: m.mod_2, bend: m.pbend_7, pedal: m.pedal_6 });
    }
    return out;
  }

  voiceState() {
    return this.voices.map((v, i) => ({
      on: v.active,
      note: v._libsdNote ? v._libsdNote.note : 0,
      chan: v._libsdNote ? v._libsdNote.chan : 0,
      prog: 0,
      env: v.active ? Math.round(32767 * (v.gain.gain.value / (v._peak || 1))) : 0,
      pitch: 0,
      lvol: 0, rvol: 0,
    }));
  }
}
