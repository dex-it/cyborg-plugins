// Бюджет задач деталей MR (NFR-2001, ADR-0008 п.4). Процессов CLI не больше предела пула плагина; здесь - очередь задач деталей, общая для всех выборок.

/**
 * Общий предел одновременных задач: все выборки сервиса делят его, а не каждая заводит свой пул.
 * Освободившийся слот отдаётся первой ожидающей задаче, не помеченной устаревшей (stale), иначе первой по порядку:
 * задачи отброшенной выборки не стоят перед задачами новой, но дорабатывают.
 */
export function createLimiter(limit: number): <T>(task: () => Promise<T>, stale?: () => boolean) => Promise<T> {
  let running = 0;
  const waiting: { go: () => void; stale: () => boolean }[] = [];
  return async <T>(task: () => Promise<T>, stale: () => boolean = () => false): Promise<T> => {
    if (running >= limit) await new Promise<void>((go) => waiting.push({ go, stale }));
    else running++;
    try {
      return await task();
    } finally {
      // Слот переходит ожидающему без освобождения: running не падает ниже занятого.
      const i = waiting.findIndex((w) => !w.stale());
      const [next] = waiting.splice(i >= 0 ? i : 0, 1);
      if (next) next.go();
      else running--;
    }
  };
}

/** Выполняет задачи не более limit одновременно; порядок результатов - порядок задач. */
export async function runLimited<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const out: T[] = new Array<T>(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await (tasks[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out;
}
