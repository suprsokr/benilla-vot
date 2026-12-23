// Same-origin fallback for audio-bridge.js when a Blob worklet URL is blocked under COEP.
class BenillaAudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    if (opts.sab) this.attach(opts.sab, opts.ringFrames || 65536);
    this.port.onmessage = (e) => {
      if (e.data && e.data.sab) this.attach(e.data.sab, e.data.ringFrames || 65536);
    };
  }
  attach(sab, ringFrames) {
    this.header = new Int32Array(sab, 0, 16);
    this.ring = new Float32Array(sab, 16 * 4, ringFrames * 2);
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
    const read = Atomics.load(header, 1);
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
