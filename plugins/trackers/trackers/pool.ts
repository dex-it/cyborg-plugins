// Пул запросов к CLI трекеров: не больше `limit` процессов разом, остальные ждут в очереди. Очередь принадлежит плагину (ядро её не ведёт: сверх 16 программ - отказ `Invalid`).
// Запрос, отменённый до старта, из очереди уходит, не запустив программу; запущенный отменяет сигнал, который доводит до `process.run` сам вызывающий.

/** Конкуренция Cyborg: не больше 6 процессов `gh` и `glab` одновременно (решение M-13, README). */
export const POOL_SIZE = 6;

export class Cancelled extends Error {
  constructor() {
    super('запрос отменён');
    this.name = 'Cancelled';
  }
}

export class Pool {
  private active = 0;
  private peakRunning = 0;
  private readonly waiting: { start(): void; reject(error: Error): void; signal: AbortSignal | undefined }[] = [];

  readonly limit: number;

  constructor(limit: number = POOL_SIZE) {
    this.limit = limit;
  }

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiting.length;
  }

  /** Наибольшее число одновременных запусков за всё время. */
  get peak(): number {
    return this.peakRunning;
  }

  /** Выполняет `task`, когда есть место; сигнал сработал в очереди - `Cancelled`, `task` не вызывается. */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Cancelled());
    return new Promise<T>((resolve, reject) => {
      const entry = {
        signal,
        start: () => {
          signal?.removeEventListener('abort', onAbort);
          this.active++;
          this.peakRunning = Math.max(this.peakRunning, this.active);
          task().then(resolve, reject).finally(() => {
            this.active--;
            this.next();
          });
        },
        reject,
      };
      const onAbort = (): void => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) {
          this.waiting.splice(at, 1);
          reject(new Cancelled());
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
      this.next();
    });
  }

  private next(): void {
    while (this.active < this.limit) {
      const entry = this.waiting.shift();
      if (!entry) return;
      entry.start();
    }
  }
}
