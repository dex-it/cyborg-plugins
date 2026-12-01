// Голосовой ввод удалённых сессий (`mic:started`, `mic:data`, `mic:end` ai-cyborg; решение D-00 п. 12, блок cyborg-harness#261).
// Цепочка: подставной `arecord` сессии на хосте -> сокет микрофона демона -> `ssh -R` вывел сокет ядра на хост -> `ctx.os.socket` плагина (этот модуль)
// -> канал `ctx.views.channel('voice')` -> вид `voice` (toolbar) просит микрофон у человека (`ctx.microphone.request`), ловит звук `getUserMedia` и шлёт PCM 16 кГц обратно.
// Протокол сокета тот же, что у MicBridge в ai-cyborg: первая строка заголовка `{"sid":"<сессия на хосте>"}`, ответ `ok\n` и сырой PCM либо `no <причина>\n` и конец.
// Отличия от ai-cyborg (решения, см. README): сокет один на плагин (ядро даёт плагину не больше двух серверов), сессию находит по `sid`; вместо «пробел нажал человек в терминале»
// запись начинается только после диалога ядра «Включить микрофон?» (доступ даёт человек, а не плагин).
import type { Disposable, SocketConnection, SocketServer, ViewChannel } from '@cyborg-harness/contracts';

/** Сколько ждать заголовка от демона, мс. */
export const HEAD_TIMEOUT_MS = 5_000;
/** Сколько ждать начала записи от вида (диалог ядра и запрос ОС ждут человека), мс. */
export const START_TIMEOUT_MS = 30_000;
/** Предел одной записи: начатую по жесту человека запись процесс хоста не продлит бесконечно. Окно доступа ядра - столько же секунд. */
export const MAX_RECORD_MS = 180_000;
const HEAD_MAX = 512;

/** Сообщения главной части виду. */
export type ToView = { type: 'start'; stream: number; seconds: number } | { type: 'stop'; stream: number };
/** Сообщения вида главной части (каналы `mic:started`, `mic:data`, `mic:end` ai-cyborg). */
export type FromView = { type: 'started'; stream: number; refusal: string | null } | { type: 'data'; stream: number; pcm: Uint8Array } | { type: 'end'; stream: number };

export interface VoiceDeps {
  /** `ctx.os.socket.serve`; без права `serve.socket` (ядро старше rc.7) - `undefined`, голос выключен. */
  serve?: (handler: (connection: SocketConnection) => void | Promise<void>) => Promise<SocketServer>;
  /** Канал к виду `voice`. */
  channel: ViewChannel;
  /** Вкладка (id сессии `sessions`) удалённой сессии `sid`; не открыта в этом окне - `undefined`. */
  tab(sid: string): string | undefined;
  /** Причина не писать для вкладки; `null` - можно. */
  refuse(tab: string): Promise<string | null>;
  log?(message: string, level?: 'warn'): void;
  startTimeoutMs?: number;
  headTimeoutMs?: number;
}

interface Stream {
  readonly connection: SocketConnection;
  readonly tab: string;
  ready: boolean;
  /** Ответ на `start` вида (или отмена) для ожидающего `begin`. */
  settle?: ((refusal: string | null) => void) | undefined;
}

const text = new TextDecoder();

/** Микрофон окна для подставного `arecord` удалённых сессий: одна запись за раз, сокет ядра один на все хосты. */
export class Voice implements Disposable {
  private server: Promise<SocketServer | null> | undefined;
  private readonly streams = new Map<number, Stream>();
  private next = 1;
  private readonly listener: Disposable;
  private readonly deps: VoiceDeps;

  constructor(deps: VoiceDeps) {
    this.deps = deps;
    this.listener = deps.channel.onMessage((message) => this.fromView(message));
  }

  /** Путь сокета ядра, который `ssh -R` выводит на хост; сокет поднимается при первом обращении. Ядро без `serve.socket` или отказ - `null`. */
  socketPath(): Promise<string | null> {
    this.server ??= this.deps.serve
      ? this.deps.serve((connection) => this.accept(connection)).catch((error: unknown) => {
          this.deps.log?.(`голосовой ввод: сокет ядра не поднят: ${error instanceof Error ? error.message : String(error)}`, 'warn');
          return null;
        })
      : Promise.resolve(null);
    return this.server.then((s) => s?.path ?? null);
  }

  /** Идёт ли запись сейчас. */
  get recording(): boolean {
    return [...this.streams.values()].some((s) => s.ready);
  }

  private accept(connection: SocketConnection): void {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let done = false;
    const timer = setTimeout(() => fail(), this.deps.headTimeoutMs ?? HEAD_TIMEOUT_MS);
    const fail = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      connection.destroy();
    };
    const sub = connection.onData((chunk) => {
      if (done) return;
      chunks.push(chunk);
      size += chunk.length;
      const all = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.length;
      }
      const nl = all.indexOf(10);
      if (nl < 0) return size > HEAD_MAX ? fail() : undefined;
      done = true;
      clearTimeout(timer);
      sub.dispose();
      void this.begin(connection, text.decode(all.subarray(0, nl)));
    });
    connection.onClose(() => {
      done = true;
      clearTimeout(timer);
    });
  }

  private async begin(connection: SocketConnection, head: string): Promise<void> {
    let sid: unknown;
    try {
      sid = (JSON.parse(head) as { sid?: unknown }).sid;
    } catch {
      sid = undefined;
    }
    const tab = typeof sid === 'string' ? this.deps.tab(sid) : undefined;
    if (tab === undefined) return void connection.end('no сессия не открыта в окне Cyborg\n').catch(() => undefined);
    // Одна запись за раз: новая вытесняет прежнюю (arecord прежней получает конец потока).
    for (const n of [...this.streams.keys()]) this.finish(n, true);
    const n = this.next++;
    const stream: Stream = { connection, tab, ready: false };
    this.streams.set(n, stream);
    connection.onClose(() => {
      if (this.streams.get(n) !== stream) return;
      this.streams.delete(n);
      stream.settle?.('запись отменена');
      void this.deps.channel.post({ type: 'stop', stream: n } satisfies ToView).catch(() => undefined);
    });
    const refusal = await this.start(n, stream);
    if (this.streams.get(n) !== stream) return;
    if (refusal) {
      this.streams.delete(n);
      void connection.end(`no ${refusal.replace(/\s+/g, ' ')}\n`).catch(() => undefined);
      return;
    }
    stream.ready = true;
    void connection.write('ok\n').catch(() => undefined);
  }

  /** Просит вид начать захват; отказ - строка для человека. */
  private async start(n: number, stream: Stream): Promise<string | null> {
    const refused = await this.deps.refuse(stream.tab).catch((error: unknown) => `не удалось проверить вкладку: ${error instanceof Error ? error.message : String(error)}`);
    if (refused) return refused;
    if (this.streams.get(n) !== stream) return 'запись отменена';
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => settle('окно Cyborg не начало запись'), this.deps.startTimeoutMs ?? START_TIMEOUT_MS);
      const settle = (refusal: string | null): void => {
        clearTimeout(timer);
        stream.settle = undefined;
        resolve(refusal);
      };
      stream.settle = settle;
      this.deps.channel.post({ type: 'start', stream: n, seconds: MAX_RECORD_MS / 1000 } satisfies ToView).catch((error: unknown) => settle(`окно Cyborg недоступно: ${error instanceof Error ? error.message : String(error)}`));
    });
  }

  private fromView(message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const m = message as Partial<FromView>;
    if (typeof m.stream !== 'number') return;
    const stream = this.streams.get(m.stream);
    if (!stream) return;
    if (m.type === 'started') stream.settle?.(typeof m.refusal === 'string' ? m.refusal.slice(0, 300) : null);
    else if (m.type === 'data') {
      if (stream.ready && m.pcm instanceof Uint8Array) void stream.connection.write(m.pcm).catch(() => undefined);
    } else if (m.type === 'end') this.finish(m.stream, false);
  }

  /** Запись закончилась: `arecord` на хосте получает конец потока; `stop` виду - только если закончил не он сам. */
  private finish(n: number, tellView: boolean): void {
    const stream = this.streams.get(n);
    if (!stream) return;
    this.streams.delete(n);
    stream.settle?.('запись отменена');
    if (tellView) void this.deps.channel.post({ type: 'stop', stream: n } satisfies ToView).catch(() => undefined);
    void stream.connection.end().catch(() => undefined);
  }

  /** Активная вкладка сменилась: запись, начатая для другой вкладки, обрывается (`keep` ai-cyborg). */
  onActive(tab: string | null): void {
    for (const [n, stream] of [...this.streams]) if (stream.tab !== tab) this.finish(n, true);
  }

  dispose(): void {
    this.listener.dispose();
    for (const n of [...this.streams.keys()]) this.finish(n, true);
  }
}
