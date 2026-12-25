import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { SessionsV12, Terminal, TreeActions, TreeScope } from '@cyborg-plugins/contracts';
import { BUILTIN_ITEMS, pasteText, type RowRef, type TreeActionItem } from './actions.ts';
import { cleanPath } from './listing.ts';
import type { RemoteSide } from './remote.ts';
import { REMOTE_PREFIX, SESSION_PREFIX } from './scopes.ts';

// Действия строки дерева в главной части (фича 22): набор берётся у `cyborg.tree-actions` (без него - встроенный), свои записи исполняет поставщик,
// встроенные - здесь: буфер обмена, вставка в сессию, открытие в системе, запуск файла (`cyborg.terminal`) и «Удалить» в корзину.
// Всё, что приходит от вида, проверяется по корням показанного дерева.

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const NO_ENTER = 'вставка без Enter: нужна открытая сессия';
const REMOTE_OFF = 'в удалённой сессии недоступно';

export interface ActionsHostDeps {
  /** Область, чьё дерево показано. */
  scope(): string;
  /** Корни показанного дерева. */
  roots(): readonly string[];
  /** Репозитории всех проектов и каталоги живых сессий: «Удалить» не уносит ни их, ни каталог с ними внутри. */
  keptDirs(): Promise<readonly string[]>;
  readonly remote: RemoteSide;
  changed(): void;
}

export interface Inspection {
  readonly reasons: Readonly<Record<string, string>>;
  readonly runnable: boolean;
}

export function registerActions(ctx: PluginContext, deps: ActionsHostDeps): { items(): Promise<readonly TreeActionItem[]> } {
  const provider = () => ctx.contracts.get('cyborg.tree-actions', 1) as Remote<TreeActions> | undefined;
  const sessions = () => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
  const terminal = () => ctx.contracts.get('cyborg.terminal', 1) as Remote<Terminal> | undefined;

  async function scopeOf(): Promise<TreeScope> {
    const id = deps.scope();
    const project = await ctx.contracts
      .get('cyborg.projects', 1)
      ?.selected()
      .catch(() => null);
    return {
      ...(id.startsWith(SESSION_PREFIX) && { sessionId: id.slice(SESSION_PREFIX.length) }),
      ...(id.startsWith(REMOTE_PREFIX) && { sessionId: id.slice(REMOTE_PREFIX.length), remote: true }),
      ...(project && { projectId: project.id }),
    };
  }

  /** Строка от вида: корень - из показанных, путь внутри него без `.` и `..`. */
  function rowOf(value: unknown): RowRef {
    const v = isRecord(value) ? value : {};
    const { root, rel, kind } = v;
    if (typeof root !== 'string' || !deps.roots().includes(root)) throw new Error('строка вне корней дерева');
    if (typeof rel !== 'string' || (kind !== 'file' && kind !== 'dir' && kind !== 'root')) throw new Error('строка дерева задана неверно');
    if (rel !== '.') cleanPath(`${root}/${rel}`, 'строка дерева');
    return { root, rel, kind };
  }

  const inside = (path: string, root: string): boolean => path.startsWith(`${root === '/' ? '' : root}/`);

  /** Абсолютный путь внутри показанного дерева (сам корень - тоже). */
  function shown(value: unknown, what: string): string {
    const path = cleanPath(value, what);
    if (!deps.roots().some((root) => path === root || inside(path, root))) throw new Error(`${what}: путь вне корней дерева`);
    return path;
  }

  /** То же для действий с локальным диском: путь клона на хосте не годится. */
  function local(value: unknown, what: string): string {
    const path = shown(value, what);
    if (deps.remote.find(path) !== undefined) throw new Error(REMOTE_OFF);
    return path;
  }

  ctx.commands.register('files.inspect', async (value): Promise<Inspection> => {
    const row = rowOf(value);
    const scope = await scopeOf();
    const path = row.rel === '.' ? row.root : `${row.root}/${row.rel}`;
    let reasons: Readonly<Record<string, string>> = {};
    const own = provider();
    // Строка идёт поставщику целиком: без неё пункты с `{root}`, `{path}` выглядели бы выключенными (регресс ai-cyborg#131).
    if (own !== undefined && scope.remote !== true) reasons = await own.reasons({ ...scope, ...row });
    else if (own !== undefined) reasons = await own.reasons({ ...scope, ...row }).catch(() => ({}));
    // «Запустить» не прячется у удалённого и отсутствующего файла: пункт называет причину (D-58).
    let runnable = false;
    const run = terminal();
    if (row.kind === 'file') {
      if (scope.remote === true || !(await exists(path))) runnable = true;
      else if (run !== undefined) runnable = await run.runnable(path).catch(() => false);
    }
    return { reasons, runnable };
  });

  async function exists(path: string): Promise<boolean> {
    return ctx.os.fs.stat(path).then(
      () => true,
      () => false,
    );
  }

  // Своя запись набора: команду исполняет поставщик, текст агенту доставляет дерево - в свою сессию или новой сессией проекта. Ответ - отказ или замечание поставщика словами либо `null`.
  ctx.commands.register('files.action', async (value, label): Promise<string | null> => {
    const row = rowOf(value);
    const own = provider();
    if (own === undefined) return 'свои действия недоступны: нет плагина кнопок';
    const scope = await scopeOf();
    const outcome = await own.run({ ...scope, ...row }, String(label));
    if ('refuse' in outcome) return outcome.refuse;
    if (!('agent' in outcome)) return null;
    const { text, submit, note } = outcome.agent;
    const s = sessions();
    if (scope.sessionId !== undefined) {
      if (typeof s?.paste !== 'function') return 'нужен плагин sessions';
      await s.paste(scope.sessionId, text, { submit });
      return note ?? null;
    }
    if (!submit) return NO_ENTER;
    if (typeof s?.create !== 'function') return 'нужен плагин sessions';
    const created = await s.create({ cwd: row.root, addDirs: deps.roots().filter((r) => r !== row.root), prompt: text });
    await s.reveal(created.sessionId).catch(() => undefined);
    return null;
  });

  ctx.commands.register('files.runnable', async (file): Promise<boolean> => {
    const run = terminal();
    return run === undefined ? false : run.runnable(local(file, 'files.runnable'));
  });
  ctx.commands.register('files.run-file', async (file) => {
    const run = terminal();
    if (run === undefined) throw new Error('запуск недоступен: нет плагина viewer');
    const path = local(file, 'files.run-file');
    // Согласие на файл запоминает `viewer`, как у кнопки просмотра; у поставщика 1.0 такого члена нет - он спрашивает каждый раз.
    await (run.runFileTrusted ? run.runFileTrusted(path) : run.runFile(path));
  });
  ctx.commands.register('files.copy', async (text) => {
    if (typeof ctx.os.clipboard?.writeText !== 'function') throw new Error('нет права на буфер обмена');
    await ctx.os.clipboard.writeText(String(text));
  });
  ctx.commands.register('files.paste', async (file) => {
    const text = pasteText(shown(file, 'files.paste'));
    const { sessionId } = await scopeOf();
    if (sessionId === undefined) throw new Error('нет открытой сессии');
    const s = sessions();
    if (typeof s?.paste !== 'function') throw new Error('нужен плагин sessions');
    if (text !== '') await s.paste(sessionId, text);
  });
  ctx.commands.register('files.open-system', async (file) => {
    if (typeof ctx.os.shell?.openPath !== 'function') throw new Error('нет права shell');
    await ctx.os.shell.openPath(local(file, 'files.open-system'));
  });

  // «Удалить» (D-67): только в корзину и только внутри корней; сам корень и `.git` не удаляются. Ссылка уходит в корзину сама,
  // путь через ссылку на каталог снаружи отклоняет шлюз ядра (раскрытый родитель должен остаться в `workspace`).
  ctx.commands.register('files.trash', async (file) => {
    const path = local(file, 'files.trash');
    if (deps.roots().includes(path)) throw new Error('Корень проекта или сессии не удаляется');
    if (path.split('/').includes('.git')) throw new Error('В каталоге .git удалять нельзя');
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    const name = path.slice(parent.length === 1 ? 1 : parent.length + 1);
    const entries = await ctx.os.fs.list(parent).catch(() => []);
    if (!entries.some((e) => e.name === name)) throw new Error('Файл не найден');
    await keep(parent, name);
    // `ctx.os.fs.trash` появился в ядре 1.0.0-rc.13 (cyborg-harness#289); на ядре без него ничего не удаляется.
    const fs = ctx.os.fs as { trash?: (target: string) => Promise<void> };
    if (typeof fs.trash !== 'function') throw new Error('корзина недоступна: это ядро ещё не отдаёт её плагинам');
    await fs.trash(path);
    deps.changed();
  });

  /** Сравниваются физические пути; у самой цели раскрывается только родитель: в корзину идёт ссылка, а не то, на что она указывает. */
  async function keep(parent: string, name: string): Promise<void> {
    const real = (dir: string): Promise<string> => ctx.os.fs.realpath(dir).catch(() => dir);
    const target = `${(await real(parent)).replace(/\/+$/, '')}/${name}`;
    for (const dir of await deps.keptDirs()) {
      const kept = await real(dir);
      if (kept === target) throw new Error('Корень проекта или сессии не удаляется');
      if (inside(kept, target)) throw new Error('Внутри есть корень проекта или сессии: каталог не удаляется');
    }
  }

  // Набор поставщика меняется (правка в окне «Кнопки») - вид перечитывает дерево.
  let subscription: { dispose(): unknown } | undefined;
  async function follow(): Promise<void> {
    const own = provider();
    if (own !== undefined && subscription === undefined) subscription = await own.onChange(() => deps.changed());
    else if (own === undefined) subscription = undefined;
    deps.changed();
  }
  const followSafe = (): void => void follow().catch((error: unknown) => ctx.log(`cyborg.tree-actions: ${messageOf(error)}`, 'warn'));
  ctx.subscriptions.add(ctx.contracts.onChange('cyborg.tree-actions', followSafe), { dispose: () => void subscription?.dispose() });
  followSafe();

  return {
    async items() {
      const own = provider();
      if (own === undefined) return BUILTIN_ITEMS;
      try {
        return await own.items(await scopeOf());
      } catch (error) {
        ctx.log(`cyborg.tree-actions.items: ${messageOf(error)}`, 'warn');
        return BUILTIN_ITEMS;
      }
    },
  };
}
