// Глобальные инструкции Claude Code (`~/.claude/CLAUDE.md`) из меню «Воркспейс» (ai-cyborg: src/main/claude-md.ts): их подгружает каждая сессия на этой
// машине. Редактор - `cyborg.editor`; права `fs.read`, `fs.write` и `shell` называют только этот файл. Писать `CLAUDE.md` плагинам ядро не даёт
// (cyborg-harness FR-CH-3031), кроме одного исключения: этот файл - после подтверждения человека в диалоге ядра на каждое сохранение. Другого пути записи нет.
import type { OsFs, PluginContext } from '@cyborg-harness/contracts';
import type { Editor } from '@cyborg-plugins/contracts';

const TITLE = 'Глобальный CLAUDE.md';
const MAX_DIALOG_TEXT = 2000;

/** Чтение глобального CLAUDE.md: нет файла - пустой текст; problem - файл есть, но не прочитан. */
export interface ClaudeMdRead {
  readonly text: string;
  readonly problem?: string;
}

const codeOf = (error: unknown): string => (error as { code?: string }).code ?? (error instanceof Error ? error.message : String(error));

export function claudeMdStore(fs: OsFs, home: string) {
  const file = `${home}/.claude/CLAUDE.md`;
  const read = async (): Promise<ClaudeMdRead> => {
    try {
      return { text: await fs.readText(file) };
    } catch (error) {
      const code = codeOf(error);
      if (code === 'NotFound' || code === 'ENOENT') return { text: '' };
      return { text: '', problem: `Файл ${file} не прочитан (${code})` };
    }
  };
  return {
    file,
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
        if (codeOf(error) === 'NotFound') return { error: `${file} не сохранён: нет каталога ${home}/.claude. Запустите claude хотя бы раз и сохраните снова.` };
        return { error: `${file} не сохранён: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}

/** Команды меню. Правка не держит вызов меню: окно редактора открыто, сколько человек пишет. */
export function registerClaudeMd(ctx: PluginContext): void {
  const home = ctx.os.paths.home;
  const store = claudeMdStore(ctx.os.fs, home);

  const notice = async (message: string): Promise<void> => {
    await ctx.dialogs.show({ kind: 'ask', title: TITLE, message: message.slice(0, MAX_DIALOG_TEXT), buttons: [{ id: 'ok', label: 'Закрыть' }] }).catch(() => undefined);
  };

  // Права манифеста называют `~/.claude`: с другим каталогом настроек плагин не правит не тот файл молча.
  const elsewhere = async (): Promise<boolean> => {
    const dir = (await ctx.os.env?.get('CLAUDE_CONFIG_DIR'))?.replace(/\/+$/, '');
    if (!dir || dir === `${home}/.claude`) return false;
    await notice(`Каталог настроек Claude Code задан переменной CLAUDE_CONFIG_DIR: ${dir}. Права плагина называют только ${store.file}; откройте ${dir}/CLAUDE.md сами.`);
    return true;
  };

  async function edit(): Promise<void> {
    if (await elsewhere()) return;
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
    if (await elsewhere()) return;
    const missing = await ctx.os.fs.stat(store.file).then(
      () => false,
      (error: unknown) => codeOf(error) === 'NotFound' || codeOf(error) === 'ENOENT',
    );
    if (missing) return notice(`Claude Code работает без глобальных инструкций: файла ${store.file} нет. Создайте его сами.`);
    try {
      await ctx.os.shell?.openPath?.(store.file);
    } catch (error) {
      await notice(`${store.file} не открыт (${codeOf(error)})`);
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
