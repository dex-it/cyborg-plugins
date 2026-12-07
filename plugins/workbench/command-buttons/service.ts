// Запись из окна «Кнопки» и каналом `commands:save`: часть src/main/buttons-service.ts ai-cyborg (без действий фичи 22 и инструментов сессий).
// Окну не доверяют: слой проверяется заново, файлы, изменившиеся после открытия окна, не затираются.

import { canonicalJson, checkLayer, MAX_COMMANDS_TEXT, type ButtonIssue, type FileLayer } from './commands.ts';
import { promptsProblem } from './buttons.ts';
import { compactPrompts, MAX_PROMPTS_TEXT, parseLaunchButtons } from './prompts.ts';
import type { FileRead } from './stores.ts';

/** Снимок файлов действий слоя (фича 22): окно передаёт его, когда действия есть. */
export interface LayerSnapshot {
  commands: string;
  actions: string;
}

export interface ButtonsSaveRequest {
  scope: FileLayer;
  commands: unknown[];
  prompts?: Record<string, unknown>;
  actions?: unknown[];
  base: { commands: unknown; prompts?: unknown; actions?: LayerSnapshot };
}

export interface ButtonsSaveReply {
  error?: string;
  issues?: ButtonIssue[];
  warnings?: ButtonIssue[];
  approvalsFailed?: true;
}

export const NOT_OPEN = 'Проект не выбран';

/** Слой проекта: раздел `commands` файла проекта. */
export interface ProjectLayer {
  /** Имя текущего проекта; `null` - слоя нет, писать в него некуда. */
  name(): string | null;
  load(): unknown;
  save(commands: unknown[]): Promise<void>;
}

export interface ButtonsDeps {
  commands: { read(): Promise<FileRead>; saveCommands(commands: unknown[]): Promise<void> };
  prompts: { read(): Promise<FileRead>; savePrompts(prompts: Record<string, unknown>): Promise<void> };
  project: ProjectLayer;
  mac: boolean;
}

const CHANGED = 'Кнопки изменились на диске после открытия окна';
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const norm = (value: unknown): string => canonicalJson(value ?? null) ?? 'null';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class ButtonsService {
  readonly #deps: ButtonsDeps;
  /** Записи по одной: сверка с диском и запись не перемежаются с другой записью плагина. */
  #chain: Promise<unknown> = Promise.resolve();

  constructor(deps: ButtonsDeps) {
    this.#deps = deps;
  }

  /** Запись из окна: слой и, в общем слое, файл промптов. base - файлы, как их прочитало окно: расхождение - отказ. */
  save(request: unknown): Promise<ButtonsSaveReply> {
    return this.#serial(() => this.#save(request));
  }

  /** commands:save: текст JSON одного слоя. */
  saveText(text: unknown, scope: unknown): Promise<{ error?: string; issues?: ButtonIssue[] }> {
    return this.#serial(async () => {
      if (typeof text !== 'string' || text.length > MAX_COMMANDS_TEXT) return { error: 'Некорректный текст кнопок' };
      if (scope !== 'global' && scope !== 'workspace') return { error: 'Неизвестный набор кнопок' };
      let raw: unknown;
      try {
        raw = JSON.parse(text) as unknown;
      } catch (error) {
        return { error: `Не JSON: ${messageOf(error)}` };
      }
      const prepared = await this.#prepare(scope, raw);
      if ('error' in prepared) return prepared;
      try {
        await this.#writeBar(scope, prepared.entries);
      } catch (error) {
        return { error: messageOf(error) };
      }
      return {};
    });
  }

  #serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(job, job);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  async #prepare(layer: FileLayer, raw: unknown): Promise<{ entries: unknown[] } | { error: string; issues?: ButtonIssue[] }> {
    if (layer === 'workspace' && this.#deps.project.name() === null) return { error: NOT_OPEN };
    const global = await this.#deps.commands.read();
    if (global.problem) return { error: global.problem };
    if (JSON.stringify(raw ?? null).length > MAX_COMMANDS_TEXT) return { error: 'Некорректный текст кнопок' };
    const checked = checkLayer(layer, raw, { global: global.raw, workspace: this.#deps.project.load() }, this.#deps.mac);
    return checked.ok ? { entries: checked.entries } : { error: checked.issues.map((i) => i.message).join('\n'), issues: checked.issues };
  }

  #writeBar(layer: FileLayer, entries: unknown[]): Promise<void> {
    return layer === 'global' ? this.#deps.commands.saveCommands(entries) : this.#deps.project.save(entries);
  }

  async #save(request: unknown): Promise<ButtonsSaveReply> {
    if (!isRecord(request) || !Array.isArray(request.commands) || !isRecord(request.base)) return { error: 'Некорректный запрос кнопок' };
    const { scope, commands, prompts, base } = request;
    if (scope !== 'global' && scope !== 'workspace') return { error: 'Неизвестный набор кнопок' };
    if (scope === 'workspace' && prompts !== undefined) return { error: 'Кнопки запуска сессий правятся только во всех проектах' };
    if (prompts !== undefined && !isRecord(prompts)) return { error: 'Некорректный текст промптов' };
    const layer = scope === 'global' ? (await this.#deps.commands.read()).raw : this.#deps.project.load();
    if (norm(layer) !== norm(base.commands)) return { error: CHANGED };
    const wantPrompts = isRecord(prompts) ? compactPrompts(prompts) : undefined;
    const current = await this.#deps.prompts.read();
    if (wantPrompts !== undefined) {
      if (norm(current.raw) !== norm(base.prompts)) return { error: CHANGED };
      if (JSON.stringify(wantPrompts).length > MAX_PROMPTS_TEXT) return { error: 'Некорректный текст промптов' };
    }
    const prepared = await this.#prepare(scope, commands);
    if ('error' in prepared) return prepared;
    const changed = wantPrompts !== undefined && norm(wantPrompts) !== norm(compactPrompts(isRecord(current.raw) ? current.raw : {}));
    if (changed) {
      if (current.problem) return { error: current.problem };
      const problem = promptsProblem(wantPrompts);
      if (problem) return { error: problem, issues: parseLaunchButtons(wantPrompts).issues };
    }
    try {
      await this.#writeBar(scope, prepared.entries);
      if (changed) await this.#deps.prompts.savePrompts(wantPrompts);
    } catch (error) {
      return { error: messageOf(error) };
    }
    return {};
  }
}
