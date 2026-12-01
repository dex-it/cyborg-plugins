// Понижение частоты и модуль worklet голосового ввода: перенос группы «микрофон: понижение частоты» из test/mic.test.ts ai-cyborg (утверждения те же).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Downsampler, FRAME_SAMPLES, TARGET_RATE } from '../ui/downsampler.js';

describe('микрофон: понижение частоты', () => {
  it('48 кГц -> 16 кГц: секунда даёт 50 кадров по 20 мс, уровень сохраняется, выход ограничен', () => {
    const down = new Downsampler(48_000, TARGET_RATE, FRAME_SAMPLES);
    const frames = down.push(new Float32Array(48_000).fill(0.5));
    assert.equal(frames.length, 50);
    assert.ok(frames.every((f) => f.length === FRAME_SAMPLES && f.every((v) => v === 16384)));
    assert.equal(new Downsampler(16_000, TARGET_RATE, 4).push(new Float32Array([2, -2, 0, 1]))[0]?.join(), '32767,-32767,0,32767');
  });

  it('44.1 кГц: дробный шаг не теряет и не копит отсчёты', () => {
    const down = new Downsampler(44_100, TARGET_RATE, FRAME_SAMPLES);
    let samples = 0;
    for (let i = 0; i < 100; i++) samples += down.push(new Float32Array(441)).length * FRAME_SAMPLES;
    assert.ok(Math.abs(samples - 16_000) <= FRAME_SAMPLES, `${String(samples)}`);
  });

  it('модуль worklet исполняется сам по себе и отдаёт те же кадры, что Downsampler', async () => {
    const posted: Int16Array[] = [];
    let Proc: (new () => { process(inputs: Float32Array[][]): boolean }) | undefined;
    const g = globalThis as Record<string, unknown>;
    g.AudioWorkletProcessor = class {
      port = { postMessage: (frame: Int16Array) => void posted.push(frame) };
    };
    g.sampleRate = 48_000;
    g.registerProcessor = (_name: string, c: typeof Proc) => (Proc = c);
    let proc: { process(inputs: Float32Array[][]): boolean };
    try {
      await import('../ui/pcm-worklet.js');
      assert.ok(Proc, 'процессор зарегистрирован');
      proc = new Proc();
    } finally {
      delete g.AudioWorkletProcessor;
      delete g.sampleRate;
      delete g.registerProcessor;
    }
    const block = new Float32Array(128).map((_, i) => Math.sin(i / 7) * 0.8);
    for (let i = 0; i < 30; i++) assert.equal(proc.process([[block]]), true);
    const direct = new Downsampler(48_000, TARGET_RATE, FRAME_SAMPLES);
    const expected = Array.from({ length: 30 }, () => direct.push(block)).flat();
    assert.equal(posted.length, expected.length);
    assert.deepEqual(posted.map((f) => [...f]), expected.map((f) => [...f]));
  });
});
