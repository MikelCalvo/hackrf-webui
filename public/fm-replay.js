// Replay buffer for live receiver audio. Loaded as an AudioWorklet module by the
// browser and imported directly by the unit tests, so it must stay dependency-free.

const FULL_SCALE = 32767;

/**
 * Mono ring of 16-bit samples addressed by absolute frame number. The listener
 * hears the frame `behind` frames before the newest one; 0 means live.
 */
export class ReplayRing {
  constructor(capacity, options = {}) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.buffer = new Int16Array(this.capacity);
    this.fadeFrames = Math.max(0, Math.floor(options.fadeFrames ?? 0));
    this.reset();
  }

  reset() {
    this.written = 0;
    this.filled = 0;
    this.behind = 0;
    this.paused = false;
    this.fade = this.fadeFrames;
  }

  status() {
    return {
      written: this.written,
      behind: this.behind,
      available: this.filled,
      capacity: this.capacity,
      paused: this.paused,
      live: !this.paused && this.behind === 0,
    };
  }

  pause() {
    this.paused = true;
  }

  play() {
    if (!this.paused) return;
    this.paused = false;
    this.fade = this.fadeFrames;
  }

  goLive() {
    if (this.paused || this.behind !== 0) this.fade = this.fadeFrames;
    this.paused = false;
    this.behind = 0;
  }

  seekBehind(frames) {
    const target = Math.max(0, Math.min(this.filled, Math.round(Number(frames) || 0)));
    if (target === this.behind) return;
    this.behind = target;
    this.fade = this.fadeFrames;
  }

  /** Resize while keeping the newest audio. Growing never restores dropped audio. */
  setCapacity(capacity) {
    const next = Math.max(1, Math.floor(capacity));
    if (next === this.capacity) return;
    const keep = Math.min(this.filled, next);
    const buffer = new Int16Array(next);
    for (let frame = this.written - keep; frame < this.written;) {
      const read = frame % this.capacity;
      const write = frame % next;
      const size = Math.min(this.written - frame, this.capacity - read, next - write);
      buffer.set(this.buffer.subarray(read, read + size), write);
      frame += size;
    }
    this.buffer = buffer;
    this.capacity = next;
    this.filled = keep;
    this.behind = Math.min(this.behind, keep);
  }

  /** Copy absolute frames [start, end), clamped to what is still buffered. */
  copy(start, end) {
    const from = Math.max(Math.floor(start), this.written - this.filled);
    const to = Math.min(Math.floor(end), this.written);
    if (!(to > from)) return new Int16Array(0);
    const samples = new Int16Array(to - from);
    const index = from % this.capacity;
    const first = Math.min(samples.length, this.capacity - index);
    samples.set(this.buffer.subarray(index, index + first));
    if (first < samples.length) samples.set(this.buffer.subarray(0, samples.length - first), first);
    return samples;
  }

  /**
   * Render one block. `input` is undefined while the source delivers nothing;
   * a delayed listener then drains the buffer until it reaches live.
   */
  process(input, output) {
    const frames = output.length;
    const incoming = input ? Math.min(input.length, frames) : 0;

    if (this.paused) {
      output.fill(0);
    } else {
      const start = this.written - this.behind;
      for (let index = 0; index < frames; index += 1) {
        const frame = start + index;
        let sample = 0;
        if (frame < this.written) {
          sample = this.buffer[frame % this.capacity] / FULL_SCALE;
        } else if (frame - this.written < incoming) {
          sample = input[frame - this.written];
        }
        if (this.fade > 0) {
          sample *= (this.fadeFrames - this.fade) / this.fadeFrames;
          this.fade -= 1;
        }
        output[index] = sample;
      }
    }

    // Read before write: the oldest block is heard before new audio replaces it.
    for (let index = 0; index < incoming; index += 1) {
      const clipped = Math.max(-1, Math.min(1, input[index]));
      this.buffer[(this.written + index) % this.capacity] = Math.round(clipped * FULL_SCALE);
    }
    this.written += incoming;
    this.filled = Math.min(this.capacity, this.filled + incoming);

    if (this.paused) {
      this.behind = Math.min(this.filled, this.behind + incoming);
    } else if (incoming < frames) {
      this.behind = Math.max(0, this.behind - (frames - incoming));
    }
  }
}

const scope = globalThis;

if (typeof scope.registerProcessor === "function") {
  const MAX_COPY_FRAMES = 96_000;

  class FmReplayProcessor extends scope.AudioWorkletProcessor {
    constructor(options) {
      super();
      const rate = scope.sampleRate;
      const seconds = Number(options?.processorOptions?.seconds) || 120;
      this.ring = new ReplayRing(Math.round(seconds * rate), { fadeFrames: Math.round(rate * 0.008) });
      if (options?.processorOptions?.paused) this.ring.pause();
      this.mix = new Float32Array(128);
      this.blocks = 0;
      this.reportEvery = Math.max(1, Math.round(rate / 128 / 5));
      this.port.onmessage = (event) => this.handle(event.data);
    }

    report() {
      this.blocks = 0;
      this.port.postMessage({ type: "status", ...this.ring.status() });
    }

    handle(message) {
      const ring = this.ring;
      switch (message?.type) {
        case "pause": ring.pause(); break;
        case "play": ring.play(); break;
        case "live": ring.goLive(); break;
        case "seek": ring.seekBehind(message.behind); break;
        case "reset": ring.reset(); break;
        case "capacity": ring.setCapacity(message.frames); break;
        case "copy": {
          // Bounded slices keep the audio thread from stalling on a long clip.
          // Anchor the first read here, not to the last UI update (up to 200 ms old).
          const start = message.start ?? ring.written - message.behind;
          const samples = ring.copy(start, start + Math.min(message.length, MAX_COPY_FRAMES));
          this.port.postMessage({ type: "copy", start, samples }, [samples.buffer]);
          return;
        }
        default: return;
      }
      this.report();
    }

    process(inputs, outputs) {
      const output = outputs[0]?.[0];
      if (!output) return true;
      const channels = inputs[0];
      let input;
      if (channels && channels.length === 1) {
        input = channels[0];
      } else if (channels && channels.length > 1) {
        if (this.mix.length !== channels[0].length) this.mix = new Float32Array(channels[0].length);
        for (let index = 0; index < this.mix.length; index += 1) {
          let sum = 0;
          for (const channel of channels) sum += channel[index];
          this.mix[index] = sum / channels.length;
        }
        input = this.mix;
      }
      this.ring.process(input, output);
      this.blocks += 1;
      if (this.blocks >= this.reportEvery) this.report();
      return true;
    }
  }

  scope.registerProcessor("fm-replay", FmReplayProcessor);
}
