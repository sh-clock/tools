// snapshot.js — exact engine-state snapshot/restore for seek-anywhere streaming.
//
// The HW and Modern engines are pure deterministic simulations: identical
// state + identical input produce identical output. A snapshot taken at a
// step boundary therefore reproduces the following samples BIT-EXACTLY —
// proven by tests/node/snapshot.test.mjs against the C-harness goldens with
// restores at many points, both engines.
//
// What is captured (everything the simulation mutates):
//   - KdtEngine scalars (tick_n, timer_sync, _lastLayerVol, _locBefore, ...)
//   - Libsd: smf_song[16] (all 32 track structs + song fields), smf_midi[16],
//     smf_port[24], vab_h[4] (incl. the parsed SD_VAB_H tone tables — NRPN
//     ADSR edits mutate those objects), tick flags.
//   - SPU/ModernSpu: every voice (registers, ADSR/sweep state, ADPCM history,
//     counters, addresses), reverb state (registers + current address + the
//     4422/2244 resample buffers), main volumes, key/endx/noise registers,
//     sim_time, counters — everything except the shared RAM (see below).
//
// Shared by reference (NOT copied — never mutated after load, so a replay
// from an older snapshot re-derives identical values):
//   - SPU RAM (reverb work-area writes are a pure function of simulation
//     state; re-running any region rewrites the same addresses identically)
//   - the KDT/VAB byte arrays
//
// Output buffers are NOT captured: snapshots exist only at chunk boundaries
// where pending output was fully consumed (takeOutput ran to empty).

// ---- prototype-preserving deep clone of plain state ----
// Handles: primitives, Array, ArrayBuffer views (same type, sliced), Map/Set,
// plain objects AND class instances (prototype kept; only own data props are
// cloned; function-valued props are skipped — methods live on prototypes or
// are re-attached hooks the caller keeps).
export function cloneState(value, share) {
  if (value === null || typeof value !== 'object') return value;
  if (share && share.has(value)) return value;
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    // typed array / DataView over its own buffer → same-type copy
    const Ctor = value.constructor;
    return new Ctor(value);
  }
  if (value instanceof Map) {
    const m = new Map();
    for (const [k, v] of value) m.set(cloneState(k, share), cloneState(v, share));
    return m;
  }
  if (value instanceof Set) {
    const s = new Set();
    for (const v of value) s.add(cloneState(v, share));
    return s;
  }
  if (Array.isArray(value)) {
    const a = new Array(value.length);
    for (let i = 0; i < value.length; i++) a[i] = cloneState(value[i], share);
    return a;
  }
  const proto = Object.getPrototypeOf(value);
  const out = Object.create(proto);
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (typeof v === 'function') continue;      // hooks (onNoteOn etc.) stay live
    out[k] = cloneState(v, share);
  }
  return out;
}

/** Snapshot a KdtEngine (either backend) at the current instant.
 *  Must be called at a chunk boundary (pending output consumed). */
export function snapshotEngine(engine) {
  const share = new Set([engine.spu.ram]);
  if (engine._kdtBytes) share.add(engine._kdtBytes);   // immutable inputs stay shared
  if (engine._vabBytes) share.add(engine._vabBytes);
  // engine-level scalars (own props; skip hooks/callbacks and the big objects)
  const eng = {};
  for (const k of Object.keys(engine)) {
    if (k === '_events') continue;                     // drained at boundaries (transient viz data)
    const v = engine[k];
    if (typeof v === 'function' || v === null || v === undefined) continue;
    if (v === engine.spu || v === engine.libspu || v === engine.libsd) continue;
    eng[k] = cloneState(v, share);
  }
  const libsd = {};
  for (const k of Object.keys(engine.libsd)) {
    if (k === 'libspu') continue;               // object identity kept (state bagged below)
    const v = engine.libsd[k];
    if (typeof v === 'function' || v === null || v === undefined) continue;
    libsd[k] = cloneState(v, share);
  }
  const libspu = {};
  for (const k of Object.keys(engine.libspu)) {
    if (k === 'spu') continue;                  // identity kept — SPU bagged separately
    const v = engine.libspu[k];
    if (typeof v === 'function' || v === null || v === undefined) continue;
    libspu[k] = cloneState(v, share);
  }
  const spu = {};
  for (const k of Object.keys(engine.spu)) {
    const v = engine.spu[k];
    if (typeof v === 'function' || v === null || v === undefined) continue;
    if (v === engine.spu.ram) continue;         // shared RAM
    if (k === 'out' || k === '_out') continue;  // pending output: empty at boundaries
    spu[k] = cloneState(v, share);
  }
  // The reverb work area lives INSIDE the shared SPU RAM and is mutated every
  // reverb sample. A replay from this snapshot reads cells written BEFORE the
  // snapshot point (delay taps) — those bytes must be captured, or a seek-back
  // replay would read "future" values (proven by snapshot.test.mjs seekback).
  const ram = engine.spu.ram;
  const rBase = Math.min(Math.max(0, engine.spu.reverb_base_address * 2), ram.length);
  const ramReverb = ram.slice(rBase);
  return { eng, libsd, libspu, spu, ramReverb, ramReverbBase: rBase };
}

/** Restore an engine to a snapshot IN PLACE (keeps live RAM, callbacks,
 *  layer config and the AudioContext-independent driver object identity). */
export function restoreEngine(engine, snap) {
  // engine scalars: overwrite only what the snapshot carries
  for (const k of Object.keys(snap.eng)) engine[k] = cloneState(snap.eng[k], null);
  // libsd + libspu + spu: full own-prop restore (shapes are static, so plain
  // assignment suffices and preserves methods and object identity)
  for (const k of Object.keys(snap.libsd)) engine.libsd[k] = cloneState(snap.libsd[k], null);
  for (const k of Object.keys(snap.libspu)) engine.libspu[k] = cloneState(snap.libspu[k], null);
  for (const k of Object.keys(snap.spu)) engine.spu[k] = cloneState(snap.spu[k], null);
  // restore the reverb work-area bytes into the shared RAM
  if (snap.ramReverb) {
    engine.spu.ram.set(snap.ramReverb, snap.ramReverbBase);
  }
  // pending output must be empty after restore (boundary invariant)
  engine.spu.out = null;
  engine.spu.out_len = 0;
  engine.spu._out_cap = 0;
}
