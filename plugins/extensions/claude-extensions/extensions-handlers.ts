/**
 * Обработчики команд плагина (каналы `extensions:*` и `hubs:*` ai-cyborg): форма аргумента и каждый путь
 * проверяются до чтения и до запуска claude. Перенос src/main/extensions-handlers.ts и `AllowedPaths` из allowed-paths.ts.
 */

import { validateAction } from './extensions-act.ts';
import { isInside } from './paths.ts';
import { MAX_DIRS, type ActionReply, type ExtensionsAction, type ExtensionsReply, type Hub, type HubContent, type ProbeReply, type UsageReply } from './shared.ts';

const OUTSIDE = 'Путь вне репозиториев проектов и каталогов сессий';

/**
 * Путь из окна принимается, только если он абсолютный и без сегментов `..`: ОС раскрывает `..` после символьной
 * ссылки иначе, чем нормализация строки, и `/repo/link/..` по строке лежал бы в `/repo`, а на деле - где угодно.
 */
function isPlainPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.includes('\0') && !value.split('/').includes('..');
}

/**
 * Каталоги, по которым отвечают команды: репозитории проектов и каталоги живых сессий. Сравнение по строке, иначе
 * написанный путь (`/tmp` и `/private/tmp`) - по физическим путям.
 */
export class AllowedPaths {
  readonly #roots: () => string[] | Promise<string[]>;
  readonly #realpath: ((dir: string) => Promise<string>) | undefined;

  constructor(roots: () => string[] | Promise<string[]>, realpath?: (dir: string) => Promise<string>) {
    this.#roots = roots;
    this.#realpath = realpath;
  }

  async allows(value: unknown): Promise<boolean> {
    if (!isPlainPath(value)) return false;
    const roots = (await this.#roots()).filter(isPlainPath);
    if (roots.some((root) => isInside(value, root))) return true;
    const real = await this.#real(value);
    if (real === null) return false;
    const realRoots = await Promise.all(roots.map((root) => this.#real(root)));
    return realRoots.some((root) => root !== null && isInside(real, root));
  }

  async assert(value: unknown): Promise<void> {
    if (!(await this.allows(value))) throw new Error(OUTSIDE);
  }

  async #real(dir: string): Promise<string | null> {
    return this.#realpath ? this.#realpath(dir).catch(() => null) : null;
  }
}

export interface ExtensionsHandlerDeps {
  allowed: AllowedPaths;
  load: (dirs: string[]) => Promise<ExtensionsReply>;
  probe: (dir: string | null) => Promise<ProbeReply>;
  act: (action: ExtensionsAction) => Promise<ActionReply>;
  hubs: { list: () => Hub[]; apply: (op: unknown) => Hub[]; find: (id: unknown) => Hub | undefined };
  fetchHub: (hub: Hub, force: boolean) => Promise<HubContent>;
  usage: () => Promise<UsageReply>;
}

export function createExtensionsHandlers(deps: ExtensionsHandlerDeps) {
  /** Прошлое чтение: им окно открывается, пока идёт новое (в ai-cyborg диалог держал его сам, а вид здесь живёт только до закрытия окна). */
  let read: { readonly key: string; readonly reply: ExtensionsReply } | undefined;
  /** Чтение, начатое открытием окна: его получает первый запрос вида тех же каталогов. */
  let ahead: { readonly key: string; readonly reply: Promise<ExtensionsReply> } | undefined;

  async function dirsOf(request: unknown): Promise<string[]> {
    const dirs = typeof request === 'object' && request !== null ? (request as { dirs?: unknown }).dirs : undefined;
    if (!Array.isArray(dirs) || dirs.length > MAX_DIRS) throw new Error('Некорректные аргументы');
    const unique = [...new Set<unknown>(dirs)];
    for (const dir of unique) await deps.allowed.assert(dir);
    return unique as string[];
  }
  const keyOf = (dirs: readonly string[]): string => JSON.stringify(dirs);
  async function fresh(dirs: string[]): Promise<ExtensionsReply> {
    const reply = await deps.load(dirs);
    read = { key: keyOf(dirs), reply };
    return reply;
  }

  return {
    /** Окно открывается: чтение идёт, пока грузится кадр вида. Отказ получит запрос вида. */
    prefetch(dirs: readonly string[]): void {
      const reply = dirsOf({ dirs }).then(fresh);
      reply.catch(() => undefined);
      ahead = { key: keyOf([...new Set(dirs)]), reply };
    },
    async load(request: unknown): Promise<ExtensionsReply> {
      const dirs = await dirsOf(request);
      const early = ahead;
      ahead = undefined;
      return early?.key === keyOf(dirs) ? early.reply : fresh(dirs);
    },
    /** Прошлое чтение тех же каталогов или null: claude не запускается. */
    async last(request: unknown): Promise<ExtensionsReply | null> {
      const key = keyOf(await dirsOf(request));
      return read?.key === key ? read.reply : null;
    },
    /** null - из каталога вне проектов: видны настройки пользователя. */
    async probe(dir: unknown): Promise<ProbeReply> {
      if (dir !== null) await deps.allowed.assert(dir);
      return deps.probe(dir as string | null);
    },
    async act(value: unknown): Promise<ActionReply> {
      const action = validateAction(value);
      if (!action) throw new Error('Некорректное действие');
      if ('dir' in action && action.dir) await deps.allowed.assert(action.dir);
      return deps.act(action);
    },
    usage: () => deps.usage(),
    hubList: () => deps.hubs.list(),
    hubApply: (op: unknown) => deps.hubs.apply(op),
    /** force - обойти сохранённый ответ GitHub (кнопка «Обновить»). */
    hubFetch(id: unknown, force?: unknown): Promise<HubContent> {
      const hub = deps.hubs.find(id);
      if (!hub) throw new Error('Такого хаба нет');
      return deps.fetchHub(hub, force === true);
    },
  };
}
