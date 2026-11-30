import type { ImageReply, ViewMessage } from '../../protocol.ts';

// Картинки документа (FR-16002): вид просит `viewer.image` и склеивает куски адреса, которые главная часть шлёт сообщениями `image` (канал ограничен 64 КиБ на сообщение).
// Картинки грузятся по одной: документ с десятком скриншотов не заваливает канал.

export interface ImageLoader {
  /** Адрес `data:` картинки по абсолютному пути; отказ - исключение с причиной. */
  load(path: string): Promise<string>;
  /** Сообщение главной части: `true`, если оно про картинку и обработано. */
  accept(message: ViewMessage): boolean;
  /** Вид закрыт: ожидающие загрузки отклоняются. */
  dispose(): void;
}

interface Pending {
  readonly parts: (string | undefined)[];
  received: number;
  total: number | undefined;
  finish: (error?: Error) => void;
}

export function imageLoader(run: <T>(command: string, ...args: unknown[]) => Promise<T>): ImageLoader {
  const pending = new Map<string, Pending>();
  let next = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;

  function once(path: string): Promise<string> {
    if (disposed) return Promise.reject(new Error('вид закрыт'));
    const id = `img-${String(++next)}`;
    return new Promise<string>((resolve, reject) => {
      const entry: Pending = {
        parts: [],
        received: 0,
        total: undefined,
        finish(error) {
          pending.delete(id);
          if (error) reject(error);
          else resolve(entry.parts.join(''));
        },
      };
      pending.set(id, entry);
      run<ImageReply>('viewer.image', path, id).then(
        (reply) => {
          if ('error' in reply) entry.finish(new Error(reply.error));
          else {
            entry.total = reply.chunks;
            complete(entry);
          }
        },
        (error: unknown) => entry.finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }

  /** Все куски на месте и ответ команды получен. */
  function complete(entry: Pending): void {
    if (entry.total !== undefined && entry.received >= entry.total) entry.finish();
  }

  return {
    load(path) {
      const job = queue.then(() => once(path));
      queue = job.catch(() => undefined);
      return job;
    },
    accept(message) {
      if (message.type !== 'image') return false;
      const entry = pending.get(message.id);
      if (entry && entry.parts[message.index] === undefined) {
        entry.parts[message.index] = message.part;
        entry.received++;
        complete(entry);
      }
      return true;
    },
    dispose() {
      disposed = true;
      for (const entry of [...pending.values()]) entry.finish(new Error('вид закрыт'));
    },
  };
}
