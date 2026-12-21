// modernSpessa.js — "Modern" playback engine: SpessaSynth (Apache-2.0,
// github.com/spessasus/spessasynth_lib + spessasynth_core) driven by the
// KDT→MIDI and VAB→SF2 conversions of this repo.
//
// Accuracy contract (modern path, no PS1 SPU emulation):
//  - Sequencing: the exported SMF (tempoMode 'game') reproduces the driver's
//    exact event timing (tempo increment ↔ us/quarter mapping, tickdiv
//    conversion, loop markers — SpessaSynth detects the "LoopStart"/"LoopEnd"
//    markers and loops, matching the KDT loop CCs).
//  - Instruments: VAB→SF2 (sample-exact ADPCM decode, empty-VAG aliasing,
//    per-zone attenuation = tone×program×VAB mvol, ADSR envelopes, loops).
//  - Dynamics: the PS1 driver scales note gain LINEARLY (vel/127); SF2
//    players use a square law. Velocities are pre-warped (v' = √(127·v),
//    measured against SpessaSynth: square law to <1%) so the modern path
//    reproduces the game's linear dynamics.
//  - Mix: the game's BGM layer model is baked into the MIDI (layer-0 channels
//    keep authored CC7 — with a CC7=127 default injected, since SF2 players
//    default to 100 while libsd defaults to 127; layers 1..7 get their
//    steady-state 127/0).
//  - Loudness: the game plays BGM at sequence volume 39/127 (SdSeqSetVol(0,
//    Q7_MULT(40,126), ...) after SdSeqPlay). The adapter applies 39/127 as a
//    master gain so modern playback matches the game's level (the exported
//    .sf2/.mid artifacts deliberately do NOT bake it).
//
// Realtime: AudioWorklet (vendor/spessasynth_processor.min.js — official
// SpessaSynth build). Offline (export): SpessaSynthProcessor.process() in a
// worker-free loop (Node tests) or chunked rendering in the browser.

import { WorkletSynthesizer, Sequencer, SoundBankLoader, SpessaSynthProcessor,
         SpessaSynthSequencer, BasicMIDI } from '../vendor/spessasynth_lib.bundle.js';
import { exportSf2 } from '../export/sf2Export.js';
import { exportMidi } from '../export/midiExport.js';

/** Sequence volume the game uses for BGM playback (see header). */
export const GAME_SEQ_VOL = 39 / 127;

const WORKLET_URL = new URL('../vendor/spessasynth_processor.min.js', import.meta.url);
// the worklet module is per-AudioContext — addModule once per context
const _workletReadyContexts = new WeakSet();

export class ModernSpessaPlayer {
  /** @param {AudioContext} ctx shared app AudioContext */
  constructor(ctx) {
    this.ctx = ctx;
    this.synth = null;
    this.seq = null;
    this.master = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.75;
    this.master.connect(this.analyser);
    this.analyser.connect(ctx.destination);
    this.master.gain.value = GAME_SEQ_VOL;
    this.onNoteOn = null;   // (ch, midi, vel) => void  (visualization)
    this.onNoteOff = null;  // (ch, midi) => void
    this.onEnded = null;
    this._destroyed = false;  // load() cancellation flag (generation counter)
    this._loadInFlight = null; // pending addSoundBank (destroy defers teardown)
    this._name = '';
    this._midiBytes = null;
    this._sf2Bytes = null;
  }

  /**
   * Prepare a song. Heavy conversions (SF2/MIDI) run synchronously here —
   * call from a user gesture; the worklet module loads once per context.
   * Cancellable: destroy() during any await aborts the load cleanly.
   * @param {Uint8Array} kdtBytes
   * @param {Uint8Array} vabBytes
   * @param {string} name track name (for MIDI metadata)
   * @param {object} layerConfig js/core/layers.js LayerConfig
   */
  async load(kdtBytes, vabBytes, name, layerConfig) {
    this._name = name || 'KDT';
    this._sf2Bytes = exportSf2(vabBytes, { name: this._name });
    this._midiBytes = exportMidi(kdtBytes, {
      tempoMode: 'game',
      layerConfig: layerConfig || null,
      velocityWarp: 'linear',
    });

    if (!_workletReadyContexts.has(this.ctx)) {
      // Cancellation-aware: a destroy() during the await must resolve as a
      // no-op, not reject (the caller's catch treats rejections as failures).
      try { await this.ctx.audioWorklet.addModule(WORKLET_URL); }
      catch (e) { if (this._destroyed) return; throw e; }
      _workletReadyContexts.add(this.ctx);
    }
    if (this._destroyed) return;
    this.synth = new WorkletSynthesizer(this.ctx, { eventsEnabled: true });
    this.synth.connect(this.master);
    // addSoundBank registers a response waiter inside SpessaSynth. destroy()
    // DEFERS the synth teardown until this settles (see destroy()) so the
    // waiter is never rejected out from under the worklet.
    const loadP = this.synth.soundBankManager.addSoundBank(this._sf2Bytes.buffer, 'main');
    this._loadInFlight = loadP;
    try { await loadP; }
    catch (e) { this._loadInFlight = null; if (this._destroyed) return; throw e; }
    this._loadInFlight = null;
    if (this._destroyed) { this._destroySynth(); return; }

    // note events for the visualizer (channel here is the synth channel = MIDI ch)
    this.synth.eventHandler.addEvent('noteOn', 'kdtPlayer', (e) => {
      if (this.onNoteOn) this.onNoteOn(e.channel, e.midiNote, e.velocity);
    });
    this.synth.eventHandler.addEvent('noteOff', 'kdtPlayer', (e) => {
      if (this.onNoteOff) this.onNoteOff(e.channel, e.midiNote);
    });

    this.seq = new Sequencer(this.synth);
    this.seq.loopCount = Infinity; // KDT songs loop (LoopStart/LoopEnd markers)
    this.seq.eventHandler.addEvent('songEnded', 'kdtPlayer', () => {
      if (this.onEnded) this.onEnded();
    });
    this.seq.loadNewSongList([{ binary: this._midiBytes.buffer.slice() }]);
  }

  play() {
    if (!this.seq) return;
    this.ctx.resume();
    this.seq.play();
  }

  pause() {
    if (!this.seq) return;
    this.seq.pause();
  }

  get playing() { return !!this.seq && !this.seq.paused && !this.seq.isFinished; }
  get positionSeconds() { return this.seq ? Math.max(0, this.seq.currentTime) : 0; }
  get duration() { return this.seq && this.seq.midiData ? this.seq.midiData.duration : 0; }

  /** Stop playback (pause the sequencer + kill all voices). */
  stop() {
    if (this.seq) { try { this.seq.pause(); } catch (e) { /* already paused */ } }
    if (this.synth) { try { this.synth.stopAll(true); } catch (e) { /* noop */ } }
  }

  /** User volume 0..1 (multiplied with the game seq-vol gain). */
  setVolume(v) {
    this.master.gain.value = Math.max(0, Math.min(1, v)) * GAME_SEQ_VOL;
  }

  _destroySynth() {
    if (this.synth) {
      try { this.synth.destroy(); } catch (e) { /* noop */ }
      this.synth = null;
    }
    this.seq = null;
  }

  destroy() {
    if (this._destroyed) return; // idempotent: a second destroy is a no-op
    this._destroyed = true;
    this.stop();
    // Cut the audio path immediately; the worklet keeps running so an
    // in-flight addSoundBank can settle normally (its response waiter is
    // resolved by the worklet — NOT rejected), then the synth is torn down.
    // Destroying mid-addSoundBank instead makes SpessaSynth reject every
    // pending response waiter -> unhandled promise rejections (page errors).
    // If the worklet never settles (pathological hang) the deferred teardown
    // never runs — a bounded CPU leak only: audio is already silent (master
    // disconnected, voices killed by stop()) and the page/context teardown
    // reclaims the node.
    try { this.master.disconnect(); } catch (e) { /* noop */ }
    try { this.analyser.disconnect(); } catch (e) { /* noop */ }
    const inFlight = this._loadInFlight;
    this._loadInFlight = null;
    if (inFlight) inFlight.then(() => this._destroySynth(), () => this._destroySynth());
    else this._destroySynth();
  }
}

/**
 * Offline render through the SpessaSynth processor (Node-safe; no AudioWorklet
 * needed). Returns { pcm: Int16Array interleaved stereo, sampleRate }.
 * The render yields to the event loop every ~0.5 s of audio (onYield) so the
 * UI can paint progress.
 * @param {Uint8Array} kdtBytes
 * @param {Uint8Array} vabBytes
 * @param {object} layerConfig
 * @param {number} seconds
 * @param {(progress: number) => void} [onProgress]
 * @param {string} [name]
 * @param {() => Promise<void>} [onYield] async hook for UI responsiveness
 */
export async function renderModernOffline(kdtBytes, vabBytes, layerConfig, seconds, onProgress, name = 'KDT', onYield = null) {
  const sf2 = exportSf2(vabBytes, { name });
  const midi = exportMidi(kdtBytes, {
    tempoMode: 'game',
    layerConfig: layerConfig || null,
    velocityWarp: 'linear',
  });

  const sampleRate = 44100;
  const synth = new SpessaSynthProcessor(sampleRate, { eventsEnabled: false });
  synth.soundBankManager.addSoundBank(SoundBankLoader.fromArrayBuffer(sf2.buffer), 'main');
  await synth.ready;

  const parsed = BasicMIDI.fromArrayBuffer(midi.buffer.slice(), name);
  // Sequencer loop: KDT songs loop; render up to `seconds` wall time.
  const seq = new SpessaSynthSequencer(synth);
  seq.loadNewSongList([parsed]);
  seq.play();
  seq.loopCount = Infinity;

  const n = Math.ceil(sampleRate * seconds);
  const L = new Float32Array(n), R = new Float32Array(n);
  const seqVolGain = GAME_SEQ_VOL; // game loudness (see header)
  let filled = 0;
  let sinceYield = 0;
  while (filled < n) {
    seq.processTick();
    const sz = Math.min(128, n - filled);
    synth.process(L, R, filled, sz);
    filled += sz;
    sinceYield += sz;
    if (onProgress && (filled & 0x3FFF) === 0) onProgress(filled / n);
    if (onYield && sinceYield >= sampleRate / 2) { // yield every ~0.5 s
      sinceYield = 0;
      await onYield();
    }
  }
  synth.stopAll(true);

  const pcm = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    let l = L[i] * seqVolGain, r = R[i] * seqVolGain;
    l = l < -1 ? -1 : (l > 1 ? 1 : l);
    r = r < -1 ? -1 : (r > 1 ? 1 : r);
    pcm[i * 2] = Math.round(l * 32767);
    pcm[i * 2 + 1] = Math.round(r * 32767);
  }
  return { pcm, sampleRate };
}
