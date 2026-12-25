// Глобальные инструкции Claude Code (`~/.claude/CLAUDE.md`, при `CLAUDE_CONFIG_DIR` - `CLAUDE.md` в нём) из меню «Воркспейс» (ai-cyborg:
// src/main/claude-md.ts): их подгружает каждая сессия на этой машине. Редактор - `cyborg.editor`; права `fs.read`, `fs.write` и `shell` называют только этот
// файл (на перенесённый переменной каталог ядро переносит их само). Писать `CLAUDE.md` плагинам ядро не даёт (cyborg-harness FR-CH-3031), кроме одного
// исключения: этот файл - после подтверждения человека в диалоге ядра на каждое сохранение. Другого пути записи нет.
import type { OsFs, PluginContext, Remote } from '@cyborg-harness/contracts';
import type { Editor, ManagedEnvironment } from '@cyborg-plugins/contracts';

const TITLE = 'Глобальный CLAUDE.md';
const MAX_DIALOG_TEXT = 2000;

/** Чтение глобального CLAUDE.md: нет файла - пустой текст; problem - файл есть, но не прочитан. */
export interface ClaudeMdRead {
  readonly text: string;
  readonly problem?: string;
}

const codeOf = (error: unknown): string => (error as { code?: string }).code ?? (error instanceof Error ? error.message : String(error));

/** Путь в том же виде, что у `path.join` ядра: запись с подтверждением в перенесённом каталоге ядро узнаёт по точной строке. */
function joinPath(dir: string, name: string): string {
  const parts: string[] = [];
  for (const part of `${dir}/${name}`.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** `configDir` - каталог настроек Claude Code, когда его переносит `CLAUDE_CONFIG_DIR`. */
export function claudeMdStore(fs: OsFs, home: string, configDir = `${home}/.claude`) {
  const file = joinPath(configDir, 'CLAUDE.md');
  const dir = file.slice(0, file.lastIndexOf('/'));
  // Ядро даёт права на перенесённый каталог, только когда переменная задана в окружении самого приложения и каталог не накрывает дом.
  const hint = (error: unknown): string =>
    codeOf(error) === 'PermissionDenied' && file !== joinPath(home, '.claude/CLAUDE.md')
      ? '. Каталог задан переменной CLAUDE_CONFIG_DIR: права на него есть, только когда она задана в окружении самого приложения и каталог не накрывает домашний. Откройте файл сами.'
      : '';
  const read = async (): Promise<ClaudeMdRead> => {
    try {
      return { text: await fs.readText(file) };
    } catch (error) {
      const code = codeOf(error);
      if (code === 'NotFound' || code === 'ENOENT') return { text: '' };
      return { text: '', problem: `Файл ${file} не прочитан (${code})${hint(error)}` };
    }
  };
  return {
    file,
    hint,
    read,
    /** Запись после сверок и подтверждения человека (спрашивает ядро внутри `writeText`). base - текст, от которого шла правка. */
    async save(text: unknown, base: unknown): Promise<{ error?: string }> {
      if (typeof text !== 'string' || typeof base !== 'string') return { error: 'Некорректная запись CLAUDE.md' };
      const current = await read();
      if (current.problem !== undefined) return { error: current.problem };
      if (current.text !== base) return { error: `${file} изменился на диске после открытия редактора. Скопируйте правку и откройте редактор заново.` };
      try {
        await fs.writeText(file, text);
        return {};
      } catch (error) {
        // Каталог настроек плагин не создаёт: права на него нет, исключение ядра - только для самого файла.
        if (codeOf(error) === 'NotFound') return { error: `${file} не сохранён: нет каталога ${dir}. Запустите claude хотя бы раз и сохраните снова.` };
        return { error: `${file} не сохранён: ${error instanceof Error ? error.message : String(error)}${hint(error)}` };
      }
    },
  };
}

/** Команды меню. Правка не держит вызов меню: окно редактора открыто, сколько человек пишет. */
export function registerClaudeMd(ctx: PluginContext): void {
  const home = ctx.os.paths.home;

  const notice = async (message: string): Promise<void> => {
    await ctx.dialogs.show({ kind: 'ask', title: TITLE, message: message.slice(0, MAX_DIALOG_TEXT), buttons: [{ id: 'ok', label: 'Закрыть' }] }).catch(() => undefined);
  };

  /**
   * `CLAUDE_CONFIG_DIR` из окружения, унаследованного при запуске приложения (D-37 ai-cyborg). `env.get` отдаёт имя со слоем «Окружения»:
   * заданное или снятое там сюда не берётся, редактор открывает файл в ~/.claude.
   */
  const inheritedConfigDir = async (): Promise<string | undefined> => {
    const managed = ctx.contracts.get('cyborg.env', 1) as Remote<ManagedEnvironment> | undefined;
    const layer = await managed?.snapshot().catch(() => undefined);
    if (layer && !layer.starting && (Object.hasOwn(layer.set, 'CLAUDE_CONFIG_DIR') || layer.unset.includes('CLAUDE_CONFIG_DIR'))) return undefined;
    return ctx.os.env?.get('CLAUDE_CONFIG_DIR');
  };

  /** Файл по унаследованному `CLAUDE_CONFIG_DIR`. Относительный каталог claude считает от каталога сессии: общего файла тогда нет, об этом говорит сообщение. */
  const current = async (): Promise<ReturnType<typeof claudeMdStore> | undefined> => {
    const custom = await inheritedConfigDir();
    if (custom && !custom.startsWith('/')) {
      await notice(`CLAUDE_CONFIG_DIR задан не абсолютным путём (${custom}): у каждой сессии свой каталог настроек. Откройте нужный CLAUDE.md сами.`);
      return undefined;
    }
    return claudeMdStore(ctx.os.fs, home, custom || undefined);
  };

  async function edit(): Promise<void> {
    const store = await current();
    if (store === undefined) return;
    const { text, problem } = await store.read();
    if (problem !== undefined) return notice(problem);
    const editor = ctx.contracts.get('cyborg.editor', 1) as unknown as Editor | undefined;
    if (editor === undefined) return notice('Редактор недоступен: включите плагин viewer.');
    let draft = text;
    for (;;) {
      const result = await editor.open({ title: TITLE, text: draft, language: 'markdown' });
      if (!result.saved) return;
      const { error } = await store.save(result.text, text);
      if (error === undefined) return;
      // Окно уже закрыто: оно открывается снова с набранным текстом, чтобы правку не потерять.
      draft = result.text;
      await notice(error);
    }
  }

  async function openInSystem(): Promise<void> {
    const store = await current();
    if (store === undefined) return;
    const missing = await ctx.os.fs.stat(store.file).then(
      () => false,
      (error: unknown) => codeOf(error) === 'NotFound' || codeOf(error) === 'ENOENT',
    );
    if (missing) return notice(`Claude Code работает без глобальных инструкций: файла ${store.file} нет. Создайте его сами.`);
    try {
      await ctx.os.shell?.openPath?.(store.file);
    } catch (error) {
      await notice(`${store.file} не открыт (${codeOf(error)})${store.hint(error)}`);
    }
  }

  let editing = false;
  ctx.commands.register('agent-claude-code.claude-md.edit', () => {
    if (editing) return;
    editing = true;
    void edit()
      .catch((error: unknown) => notice(`Правка не выполнена: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => (editing = false));
  });
  ctx.commands.register('agent-claude-code.claude-md.open', () => openInSystem());
}
