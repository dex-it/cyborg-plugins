// Вид `voice`: захват микрофона по просьбе главной части. Настоящий getUserMedia, AudioWorklet и диалог ядра - только в окне приложения (README, «Проверка на живом хосте»);
// здесь они подставные и проверяется порядок: просьба человеку -> дорожки -> worklet -> кадры главной части; отказ, срок окна и скрытие вида отпускают дорожки.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UiContext } from '@cyborg-harness/contracts';
import { mount } from '../ui/voice.ts';
import { until, withDocument, FakeElement } from './dom.ts';

interface Rig {
  readonly posted: Record<string, unknown>[];
  readonly calls: string[];
  readonly tracks: { stopped: boolean }[];
  send(message: unknown): void;
  end(reason: string): void;
  hide(): void;
  worklet: { onmessage?: (e: { data: Int16Array }) => void };
  dispose(): void;
}

async function viewRig(answer: boolean, body: (r: Rig) => Promise<void>): Promise<void> {
  const posted: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const tracks: { stopped: boolean }[] = [];
  const worklet: Rig['worklet'] = {};
  let onMessage: ((m: unknown) => void) | undefined;
  let onEnd: ((reason: string) => void) | undefined;
  let onVisible: ((v: boolean) => void) | undefined;
  const g = globalThis as Record<string, unknown>;
  const saved = { navigator: Object.getOwnPropertyDescriptor(g, 'navigator'), AudioContext: g.AudioContext, AudioWorkletNode: g.AudioWorkletNode };
  Object.defineProperty(g, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          calls.push('getUserMedia');
          const track = { stopped: false, stop() { track.stopped = true; } };
          tracks.push(track);
          return { getTracks: () => [track] };
        },
      },
    },
  });
  g.AudioContext = class {
    audioWorklet = { addModule: async (url: string) => void calls.push(`addModule:${url}`) };
    destination = {};
    createGain() { return { gain: { value: 1 }, connect: (n: unknown) => n }; }
    createMediaStreamSource() { return { connect: () => undefined }; }
    close = async () => void calls.push('close');
  };
  g.AudioWorkletNode = class {
    port = worklet;
    connect(n: unknown) { return n; }
  };
  const ctx = {
    channel: { post: async (m: Record<string, unknown>) => void posted.push(m), onMessage: (l: (m: unknown) => void) => ((onMessage = l), { dispose: () => undefined }) },
    microphone: {
      request: async (o: { seconds: number }) => (calls.push(`request:${String(o.seconds)}`), answer),
      release: async () => void calls.push('release'),
      onEnd: (l: (r: string) => void) => ((onEnd = l), { dispose: () => undefined }),
    },
    onVisibilityChange: (l: (v: boolean) => void) => ((onVisible = l), { dispose: () => undefined }),
  } as unknown as UiContext;
  await withDocument(async () => {
    const root = new FakeElement('div');
    const view = mount(root as unknown as HTMLElement, ctx);
    try {
      await body({ posted, calls, tracks, worklet, send: (m) => onMessage?.(m), end: (r) => onEnd?.(r), hide: () => onVisible?.(false), dispose: () => view.dispose() });
    } finally {
      view.dispose();
    }
  }).finally(() => {
    if (saved.navigator) Object.defineProperty(g, 'navigator', saved.navigator);
    else delete g.navigator;
    g.AudioContext = saved.AudioContext;
    g.AudioWorkletNode = saved.AudioWorkletNode;
  });
}

describe('вид voice: захват по просьбе главной части', () => {
  it('start: просьба человеку на столько секунд, сколько назвала главная часть, затем дорожки, worklet-файл и started без отказа; кадры worklet уходят главной части', async () => {
    await viewRig(true, async (r) => {
      r.send({ type: 'start', stream: 3, seconds: 180 });
      await until(() => r.posted.some((m) => m.type === 'started'), 'started');
      assert.deepEqual(r.posted[0], { type: 'started', stream: 3, refusal: null });
      assert.equal(r.calls[0], 'request:180');
      assert.equal(r.calls[1], 'getUserMedia');
      assert.match(r.calls[2] ?? '', /^addModule:.*pcm-worklet\.js$/);
      const frame = new Int16Array([1, 2, 3, 4]);
      r.worklet.onmessage?.({ data: frame });
      const data = r.posted.find((m) => m.type === 'data');
      assert.equal(data?.stream, 3);
      assert.deepEqual([...(data?.pcm as Uint8Array)], [...new Uint8Array(frame.buffer)]);
    });
  });

  it('человек отказал: started с причиной, микрофон не открывался', async () => {
    await viewRig(false, async (r) => {
      r.send({ type: 'start', stream: 1, seconds: 60 });
      await until(() => r.posted.length > 0, 'ответ');
      assert.deepEqual(r.posted[0], { type: 'started', stream: 1, refusal: 'человек не разрешил микрофон этого компьютера' });
      assert.equal(r.calls.includes('getUserMedia'), false);
    });
  });

  it('stop от главной части, закрытие окна доступа ядром и скрытие вида останавливают дорожки; закрытие ядром и скрытие сообщают end', async () => {
    await viewRig(true, async (r) => {
      r.send({ type: 'start', stream: 1, seconds: 60 });
      await until(() => r.posted.some((m) => m.type === 'started'), 'started');
      r.send({ type: 'stop', stream: 1 });
      assert.equal(r.tracks[0]?.stopped, true);
      assert.equal(r.posted.some((m) => m.type === 'end'), false, 'stop - решение главной части: end не нужен');
      r.send({ type: 'start', stream: 2, seconds: 60 });
      await until(() => r.posted.filter((m) => m.type === 'started').length === 2, 'второй started');
      r.end('expired');
      assert.equal(r.tracks[1]?.stopped, true);
      assert.deepEqual(r.posted.at(-1), { type: 'end', stream: 2 });
      r.send({ type: 'start', stream: 3, seconds: 60 });
      await until(() => r.posted.filter((m) => m.type === 'started').length === 3, 'третий started');
      r.hide();
      assert.equal(r.tracks[2]?.stopped, true);
      assert.deepEqual(r.posted.at(-1), { type: 'end', stream: 3 });
    });
  });

  it('нет микрофона (getUserMedia отказал): started с причиной, дорожки отпущены', async () => {
    await viewRig(true, async (r) => {
      (globalThis.navigator.mediaDevices as unknown as { getUserMedia: () => Promise<never> }).getUserMedia = () => Promise.reject(new Error('NotAllowedError'));
      r.send({ type: 'start', stream: 1, seconds: 60 });
      await until(() => r.posted.length > 0, 'ответ');
      assert.deepEqual(r.posted[0], { type: 'started', stream: 1, refusal: 'микрофон этого компьютера недоступен: NotAllowedError' });
    });
  });
});
