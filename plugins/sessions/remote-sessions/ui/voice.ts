import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { FromView, ToView } from '../voice.ts';
import { el } from './dom.ts';

// Вид `voice` (панель инструментов): захват микрофона по просьбе главной части для подставного arecord удалённой сессии (`mic:start`, `mic:stop`, `mic:started`, `mic:data`, `mic:end` ai-cyborg).
// Доступ к микрофону даёт человек в диалоге ядра (`ctx.microphone.request`), окно доступа ограничено по времени и закрывается при скрытии вида; звук на диск не пишется.
// Кадры PCM 16 кГц моно s16le по 20 мс делает AudioWorklet (`pcm-worklet.js`), вид шлёт их главной части каналом.

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface Capture {
  stopped: boolean;
  media?: MediaStream;
  audio?: AudioContext;
}

export function mount(root: HTMLElement, ctx: UiContext): Disposable {
  const captures = new Map<number, Capture>();
  const status = el('span', { id: 'voice-status', className: 'hint', textContent: 'Голос: ждёт /voice', hidden: true });
  root.append(status);
  const show = (): void => {
    status.hidden = captures.size === 0;
    status.textContent = captures.size > 0 ? 'Микрофон: идёт запись' : 'Голос: ждёт /voice';
  };
  const post = (message: FromView): void => void ctx.channel.post(message).catch(() => undefined);

  const release = (stream: number): Capture | undefined => {
    const c = captures.get(stream);
    if (!c) return undefined;
    captures.delete(stream);
    c.stopped = true;
    for (const track of c.media?.getTracks() ?? []) track.stop();
    void c.audio?.close().catch(() => undefined);
    if (captures.size === 0) void ctx.microphone.release().catch(() => undefined);
    show();
    return c;
  };
  const finish = (stream: number): void => {
    if (release(stream)) post({ type: 'end', stream });
  };

  const start = async (stream: number, seconds: number): Promise<void> => {
    const c: Capture = { stopped: false };
    captures.set(stream, c);
    try {
      if (!(await ctx.microphone.request({ seconds }))) {
        release(stream);
        return post({ type: 'started', stream, refusal: 'человек не разрешил микрофон этого компьютера' });
      }
      c.media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      if (c.stopped) return void release(stream);
      c.audio = new AudioContext();
      await c.audio.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url).href);
      if (c.stopped) return void release(stream);
      const node = new AudioWorkletNode(c.audio, 'cyborg-pcm16k');
      node.port.onmessage = (event: MessageEvent<Int16Array>) => {
        if (!c.stopped) post({ type: 'data', stream, pcm: new Uint8Array(event.data.buffer) });
      };
      const mute = c.audio.createGain();
      mute.gain.value = 0;
      c.audio.createMediaStreamSource(c.media).connect(node);
      // Узел без пути к выходу контекст может не обрабатывать: тишина в destination держит его живым.
      node.connect(mute).connect(c.audio.destination);
      show();
      post({ type: 'started', stream, refusal: null });
    } catch (error) {
      release(stream);
      post({ type: 'started', stream, refusal: `микрофон этого компьютера недоступен: ${messageOf(error)}` });
    }
  };

  const listener = ctx.channel.onMessage((message) => {
    const m = message as Partial<ToView>;
    if (typeof m?.stream !== 'number') return;
    if (m.type === 'start') void start(m.stream, typeof m.seconds === 'number' ? m.seconds : 60);
    else if (m.type === 'stop') release(m.stream);
  });
  // Окно доступа закрылось само (срок, скрытие вида, выгрузка): дорожки останавливаем, хост получает конец потока.
  const ended = ctx.microphone.onEnd(() => {
    for (const stream of [...captures.keys()]) finish(stream);
  });
  const hidden = ctx.onVisibilityChange((visible) => {
    if (!visible) for (const stream of [...captures.keys()]) finish(stream);
  });
  return {
    dispose: () => {
      listener.dispose();
      ended.dispose();
      hidden.dispose();
      for (const stream of [...captures.keys()]) finish(stream);
      status.remove();
    },
  };
}
