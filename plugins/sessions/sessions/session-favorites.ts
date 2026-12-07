// Избранные прошлые сессии по проектам: номера разговоров, вид «Сессии проекта» ставит их первыми и не отсекает лимитом. Перенос src/main/session-favorites.ts
// ai-cyborg: файл `session-favorites.json` в каталоге данных плагина, не больше 500 отметок на проект. Запись - через шлюз `ctx.os.fs` (атомарно, права не нужно).

import type { TextFiles } from './child-sessions.ts';

const LIMIT = 500;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isSessionId = (value: unknown): value is string => typeof value === 'string' && SESSION_ID.test(value);

export class SessionFavorites {
  readonly file: string;
  private readonly fs: TextFiles;
  private queue: Promise<void> = Promise.resolve();

  constructor(file: string, fs: TextFiles) {
    this.file = file;
    this.fs = fs;
  }

  private async read(): Promise<Record<string, string[]>> {
    try {
      const data: unknown = JSON.parse(await this.fs.readText(this.file));
      if (typeof data !== 'object' || data === null || Array.isArray(data)) return {};
      const out: Record<string, string[]> = {};
      for (const [project, ids] of Object.entries(data)) if (Array.isArray(ids)) out[project] = ids.filter(isSessionId);
      return out;
    } catch {
      return {};
    }
  }

  async of(projectId: string): Promise<Set<string>> {
    await this.queue;
    return new Set((await this.read())[projectId] ?? []);
  }

  /** Отметка ставится или снимается; чужой номер - отказ с причиной для человека. Записи идут по очереди и не теряют друг друга. */
  async set(projectId: string, id: unknown, on: boolean): Promise<void> {
    if (!isSessionId(id)) throw new Error('Некорректный номер сессии');
    const write = this.queue.then(async () => {
      const all = await this.read();
      const ids = (all[projectId] ?? []).filter((x) => x !== id);
      if (!on && ids.length === (all[projectId] ?? []).length) return;
      if (on) ids.push(id);
      if (ids.length) all[projectId] = ids.slice(-LIMIT);
      else delete all[projectId];
      await this.fs.writeText(this.file, JSON.stringify(all));
    });
    this.queue = write.catch(() => undefined);
    return write;
  }
}
