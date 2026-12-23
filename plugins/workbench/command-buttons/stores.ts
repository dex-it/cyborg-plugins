// Общие файлы плагина в его каталоге данных (в ai-cyborg userData/commands.json и userData/prompts.json): один на все воркспейсы.
// Перенос src/main/command-store.ts и prompt-store.ts. Запись атомарна (`fs.writeText` ядра: временный файл и rename).

import type { OsFs } from '@cyborg-harness/contracts';

/** raw - корень файла как записан (нет файла - undefined), problem - файл есть, но не прочитан или не JSON. */
export interface FileRead {
  raw: unknown;
  problem?: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): string | undefined => (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined);

class JsonFile {
  readonly file: string;
  readonly #fs: OsFs;
  readonly #what: string;

  constructor(fs: OsFs, file: string, what: string) {
    this.#fs = fs;
    this.file = file;
    this.#what = what;
  }

  async read(): Promise<FileRead> {
    let text: string;
    try {
      text = await this.#fs.readText(this.file);
    } catch (error) {
      if (codeOf(error) === 'NotFound') return { raw: undefined };
      return { raw: undefined, problem: `${this.#what} ${this.file} не прочитан (${messageOf(error)})` };
    }
    try {
      return { raw: JSON.parse(text) as unknown };
    } catch (error) {
      return { raw: undefined, problem: `${this.#what} ${this.file} не разобран (${messageOf(error)})` };
    }
  }

  async write(value: unknown): Promise<void> {
    await this.#fs.mkdir(this.file.slice(0, this.file.lastIndexOf('/')));
    await this.#fs.writeText(this.file, `${JSON.stringify(value, null, 2)}\n`);
  }
}

/** Общий набор кнопок команд: корень - массив кнопок того же вида, что поле `commands` раздела `config` воркспейса. */
export class CommandStore extends JsonFile {
  constructor(fs: OsFs, file: string) {
    super(fs, file, 'Файл общих кнопок');
  }

  /** Не прочитанный файл не затирается: в редакторе был встроенный набор вместо записанного. */
  async saveCommands(commands: unknown[]): Promise<void> {
    const { problem } = await this.read();
    if (problem) throw new Error(`${problem}: исправьте его, кнопки записаны не были`);
    await this.write(commands);
  }
}

/** Промпты кнопок запуска сессий: корень - объект `{ "<id>": { "text", "description" } }`. */
export class PromptStore extends JsonFile {
  constructor(fs: OsFs, file: string) {
    super(fs, file, 'Файл промптов');
  }

  /** Для старта сессии: файл, который не прочитан, - ошибка, а не молчаливая замена встроенными промптами. */
  async load(): Promise<unknown> {
    const { raw, problem } = await this.read();
    if (problem) throw new Error(`${problem}. Исправьте его или окно «Кнопки…».`);
    return raw;
  }

  savePrompts(prompts: Record<string, unknown>): Promise<void> {
    return this.write(prompts);
  }
}

/** Общий файл действий (дерево и консольные команды): `{ "version": 1, "entries": [...] }`. */
export class ActionFile extends JsonFile {
  constructor(fs: OsFs, file: string) {
    super(fs, file, 'Файл действий');
  }
}
