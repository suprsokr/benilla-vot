// Browser audio bridge for the wasm client. The Rust mixer (kira) renders on the main thread
// and pushes interleaved stereo f32 chunks into a SharedArrayBuffer ring; a small AudioWorklet
// drains the ring on the audio thread. Requires cross-origin isolation (SharedArrayBuffer).
//
// Exposes window.benillaAudio:
//   ensure(rate) -> actual AudioContext sample rate (rate=0 lets the browser choose)
//   roomFrames() -> free frames in the ring
//   bufferedFrames() -> frames waiting in the ring
//   push(samples) -> bool (interleaved stereo Float32Array; false when full or not ready)
//   running() -> bool (context running and worklet attached)
//   underruns() -> number of worklet starved cycles
//   stats() -> counters and state for tests
//   stop() -> tear down the context and ring
//   resume() -> resume a suspended AudioContext (also armed on pointer/key/touch gestures)
(function () {
  'use strict';

  const RING_FRAMES = 65536; // ~1.36 s at 48 kHz stereo: absorbs the wasm world-load stall
  const HEADER_I32 = 16;
  const HEADER_BYTES = HEADER_I32 * 4;
  const BYTES = HEADER_BYTES + RING_FRAMES * 2 * 4;
  // Header layout (Int32Array):
  //   0 write cursor (total frames written, wraps when read as int32)
  //   1 read cursor  (total frames consumed)
  //   2 underrun cycles
  //   3 underrun frames
  //   4 worklet attached (0/1)

  const WORKLET_SOURCE = `
class BenillaAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    if (opts.sab) this.attach(opts.sab, opts.ringFrames || ${RING_FRAMES});
    this.port.onmessage = (e) => {
      if (e.data && e.data.sab) this.attach(e.data.sab, e.data.ringFrames || ${RING_FRAMES});
    };
  }
  attach(sab, ringFrames) {
    this.header = new Int32Array(sab, 0, ${HEADER_I32});
    this.ring = new Float32Array(sab, ${HEADER_BYTES}, ringFrames * 2);
    this.ringFrames = ringFrames;
    Atomics.store(this.header, 4, 1);
  }
  process(inputs, outputs) {
    const out = outputs[0];
    const left = out[0];
    const right = out[1] || out[0];
    const frames = left.length;
    if (!this.ring) {
      left.fill(0);
      if (right !== left) right.fill(0);
      return true;
    }
    const header = this.header;
    const ring = this.ring;
    const cap = this.ringFrames;
    const write = Atomics.load(header, 0);
    let read = Atomics.load(header, 1);
    const avail = (write - read) | 0;
    if (avail <= 0) {
      left.fill(0);
      if (right !== left) right.fill(0);
      if (write !== 0) {
        Atomics.add(header, 2, 1);
        Atomics.add(header, 3, frames);
      }
      return true;
    }
    const take = avail < frames ? avail : frames;
    let idx = (read >>> 0) % cap;
    for (let i = 0; i < take; i++) {
      left[i] = ring[idx * 2];
      right[i] = ring[idx * 2 + 1];
      idx++;
      if (idx === cap) idx = 0;
    }
    if (take < frames) {
      for (let i = take; i < frames; i++) {
        left[i] = 0;
        right[i] = 0;
      }
      if (write !== 0) {
        Atomics.add(header, 2, 1);
        Atomics.add(header, 3, frames - take);
      }
    }
    Atomics.store(header, 1, (read + take) | 0);
    return true;
  }
}
registerProcessor('benilla-audio', BenillaAudioProcessor);
`;

  const state = {
    ctx: null,
    node: null,
    sab: null,
    header: null,
    ring: null,
    workletReady: false,
    workletPromise: null,
    workletAttempting: false,
    workletFailed: false,
    blobUrl: null,
    gesturesArmed: false,
  };

  function tryResume() {
    const ctx = state.ctx;
    if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
      try {
        const p = ctx.resume();
        if (p && p.catch) p.catch(() => {});
      } catch (e) {}
    }
  }

  function installGestureResume() {
    if (state.gesturesArmed) return;
    state.gesturesArmed = true;
    const events = ['pointerdown', 'mousedown', 'keydown', 'touchstart'];
    for (const name of events) {
      window.addEventListener(name, tryResume, { capture: true, passive: true });
    }
  }

  async function setupWorklet() {
    const ctx = state.ctx;
    const sab = state.sab;
    if (!ctx || !sab) return;
    state.workletAttempting = true;
    state.workletFailed = false;
    try {
      const versions = window.__benillaVersions;
      const workletToken = versions && versions['/audio-worklet.js'];
      const workletUrl = new URL(
        './audio-worklet.js' + (workletToken ? `?v=${encodeURIComponent(workletToken)}` : ''),
        location.href,
      ).href;
      try {
        state.blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
        try {
          await ctx.audioWorklet.addModule(state.blobUrl);
        } catch (blobErr) {
          await ctx.audioWorklet.addModule(workletUrl);
        }
      } catch (e) {
        state.workletFailed = true;
        console.error('[benilla-audio] could not load the audio worklet module', e);
        return;
      }
      if (state.ctx !== ctx) return; // stopped while loading
      try {
        const node = new AudioWorkletNode(ctx, 'benilla-audio', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: 'explicit',
          processorOptions: { sab, ringFrames: RING_FRAMES },
        });
        node.connect(ctx.destination);
        state.node = node;
        state.workletReady = true;
      } catch (e) {
        state.workletFailed = true;
        console.error('[benilla-audio] could not create the AudioWorkletNode', e);
      }
    } finally {
      state.workletAttempting = false;
    }
  }

  function ensure(rate) {
    if (state.ctx && state.ctx.state === 'closed') {
      state.ctx = null;
      state.node = null;
      state.workletReady = false;
      state.header = null;
      state.ring = null;
      state.sab = null;
      state.workletPromise = null;
      state.workletFailed = false;
      state.workletAttempting = false;
    }
    if (!state.ctx) {
      const opts = { latencyHint: 'interactive' };
      if (rate && rate > 0) opts.sampleRate = rate;
      const ctx = new AudioContext(opts);
      const sab = new SharedArrayBuffer(BYTES);
      state.ctx = ctx;
      state.sab = sab;
      state.header = new Int32Array(sab, 0, HEADER_I32);
      state.ring = new Float32Array(sab, HEADER_BYTES, RING_FRAMES * 2);
      state.workletReady = false;
      state.workletFailed = false;
      state.node = null;
      installGestureResume();
      state.workletPromise = setupWorklet();
      tryResume();
    } else if (!state.workletReady && !state.workletAttempting && state.workletFailed) {
      // Retry a transient worklet load/creation failure on the next ensure() call.
      state.workletPromise = setupWorklet();
    }
    return state.ctx.sampleRate;
  }

  function running() {
    return !!(state.ctx && state.ctx.state === 'running' && state.workletReady && state.header);
  }

  function usedFrames() {
    const h = state.header;
    if (!h) return 0;
    const w = Atomics.load(h, 0);
    const r = Atomics.load(h, 1);
    return (w - r) >>> 0;
  }

  function bufferedFrames() {
    return usedFrames();
  }

  function roomFrames() {
    if (!state.header) return 0;
    const used = usedFrames();
    return used >= RING_FRAMES ? 0 : RING_FRAMES - used;
  }

  function push(samples) {
    const h = state.header;
    const ring = state.ring;
    if (!h || !ring || !state.workletReady) return false;
    if (!samples || samples.length === undefined) return false;
    const frames = (samples.length / 2) | 0;
    if (frames <= 0) return false;
    const used = usedFrames();
    if (used + frames > RING_FRAMES) return false;
    const write = Atomics.load(h, 0);
    let idx = (write >>> 0) % RING_FRAMES;
    const n = frames * 2;
    for (let i = 0; i < n; i += 2) {
      ring[idx * 2] = samples[i];
      ring[idx * 2 + 1] = samples[i + 1];
      idx++;
      if (idx === RING_FRAMES) idx = 0;
    }
    Atomics.store(h, 0, (write + frames) | 0);
    return true;
  }

  function underruns() {
    return state.header ? Atomics.load(state.header, 2) >>> 0 : 0;
  }

  function stats() {
    const h = state.header;
    const ctx = state.ctx;
    const w = h ? Atomics.load(h, 0) : 0;
    const r = h ? Atomics.load(h, 1) : 0;
    const buffered = h ? ((w - r) >>> 0) : 0;
    return {
      read: r >>> 0,
      write: w >>> 0,
      underruns: h ? Atomics.load(h, 2) >>> 0 : 0,
      underrunFrames: h ? Atomics.load(h, 3) >>> 0 : 0,
      bufferedFrames: buffered,
      roomFrames: h ? Math.max(0, RING_FRAMES - buffered) : 0,
      ringFrames: RING_FRAMES,
      state: ctx ? ctx.state : 'none',
      sampleRate: ctx ? ctx.sampleRate : 0,
      currentTime: ctx ? ctx.currentTime : 0,
      workletReady: state.workletReady,
      running: running(),
    };
  }

  function stop() {
    const node = state.node;
    const ctx = state.ctx;
    state.node = null;
    state.ctx = null;
    state.sab = null;
    state.header = null;
    state.ring = null;
    state.workletReady = false;
    state.workletPromise = null;
    if (node) {
      try {
        node.disconnect();
      } catch (e) {}
    }
    if (ctx && ctx.state !== 'closed') {
      try {
        const p = ctx.close();
        if (p && p.catch) p.catch(() => {});
      } catch (e) {}
    }
    if (state.blobUrl) {
      try {
        URL.revokeObjectURL(state.blobUrl);
      } catch (e) {}
      state.blobUrl = null;
    }
  }

  function resume() {
    const ctx = state.ctx;
    if (!ctx) return Promise.resolve();
    return ctx.resume();
  }

  window.benillaAudio = {
    ensure,
    roomFrames,
    bufferedFrames,
    push,
    running,
    underruns,
    stats,
    stop,
    resume,
  };
})();
