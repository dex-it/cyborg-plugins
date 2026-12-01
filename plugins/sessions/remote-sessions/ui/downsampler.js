// Понижение частоты для голосового ввода: исполняется внутри AudioWorklet (грузится файлом своего origin, blob: закрыт), поэтому обычный JS без сборки.
// Источник единственный: проверяет его test/voice-pcm.test.ts (то же, что тест Downsampler в ai-cyborg).

/** Частота, которую ждёт `arecord -r 16000` Claude Code. */
export const TARGET_RATE = 16_000;
/** 20 мс при 16 кГц. */
export const FRAME_SAMPLES = 320;

/** Понижение частоты усреднением окна: речи для распознавания хватает. */
export class Downsampler {
  constructor(rate, target, size) {
    this.size = size;
    this.ratio = rate / target;
    this.acc = 0;
    this.sum = 0;
    this.count = 0;
    this.frame = new Int16Array(size);
    this.fill = 0;
  }

  /** Готовые кадры s16le из очередного блока float-отсчётов. */
  push(input) {
    const out = [];
    for (let i = 0; i < input.length; i++) {
      this.sum += input[i];
      this.count++;
      this.acc++;
      if (this.acc < this.ratio) continue;
      this.acc -= this.ratio;
      const v = Math.max(-1, Math.min(1, this.sum / this.count));
      this.sum = 0;
      this.count = 0;
      this.frame[this.fill++] = Math.round(v * 32767);
      if (this.fill === this.size) {
        out.push(this.frame);
        this.frame = new Int16Array(this.size);
        this.fill = 0;
      }
    }
    return out;
  }
}
