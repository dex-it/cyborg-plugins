// Модуль AudioWorklet: берёт звук микрофона блоками, отдаёт кадры PCM 16 кГц моно s16le по 20 мс. Грузится виду `voice` как `audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url))`.
import { Downsampler, FRAME_SAMPLES, TARGET_RATE } from './downsampler.js';

registerProcessor(
  'cyborg-pcm16k',
  class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.down = new Downsampler(sampleRate, TARGET_RATE, FRAME_SAMPLES);
    }

    process(inputs) {
      const input = inputs[0] && inputs[0][0];
      if (input) for (const frame of this.down.push(input)) this.port.postMessage(frame, [frame.buffer]);
      return true;
    }
  },
);
