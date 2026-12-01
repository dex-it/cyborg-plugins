export const TARGET_RATE: number;
export const FRAME_SAMPLES: number;
export class Downsampler {
  constructor(rate: number, target: number, size: number);
  push(input: Float32Array): Int16Array[];
}
