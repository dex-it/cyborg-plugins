import type { Agent, Disposable, PluginModule } from '@cyborg-harness/contracts';
import { claudeArgs, EFFORTS, LAUNCH_SCRIPT, mcpConfig, MODELS, SESSION_ID } from './args.ts';
import { builtinPlugins } from './builtin.ts';
import { registerClaudeMd } from './claude-md.ts';
import { deleteSessions, listHistory, namedHistory, resumeCwd, sessionFacts } from './history.ts';
import { hookSettings, STOP_QUIET_MS, translate, waitAfterStop, type HookEvent } from './hooks.ts';
import { inputStates } from './input.ts';

export { claudeArgs, LAUNCH_SCRIPT } from './args.ts';
export { waitAfterStop } from './hooks.ts';

const SLICE_BYTES = 256 * 1024;
// Файлы событий убитого приложения: без pid в имени отличить их от живых нельзя, поэтому убираются давние.
// Тот же срок у файлов настроек других версий: свой живой экземпляр освежает перед каждой сессией.
const ORPHAN_AGE_MS = 7 * 24 * 3600_000;
const SETTINGS_NAME = /^claude-hooks-[0-9a-f]{12}\.json$/;

async function contentHash(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 12);
}

/** Что плагин помнит о сессии, пока она идёт. */
interface Tracked {
  /** Сколько байт файла событий уже отдано подписчику; нет - подписка начнётся с конца файла. */
  offset?: number;
  /** Текущий каталог сессии: смена идёт событием `cwd`. */
  cwd?: string;
  /** Сессию просили продолжить: без `SessionStart` в файле её выход - `resumeFailed`. */
  resume: boolean;
  /**
   * Worktree продолженной сессии из журнала: уходит первой подписке событием `cwd`. `cwd` остаётся каталогом запуска,
   * поэтому `SessionStart` с ним события не даёт и worktree не перетирает.
   */
  resumed?: string;
}

/** В файле событий есть начало сессии: claude загрузился и прочитал журнал. */
function startedSession(text: string): boolean {
  return text.split('\n').some((line) => {
    try {
      return (JSON.parse(line) as HookEvent).hook_event_name === 'SessionStart';
    } catch {
      return false;
    }
  });
}

const plugin: PluginModule = {
  async activate(ctx) {
    const { fs, paths } = ctx.os;
    // Имя - по содержимому: экземпляр другой версии с теми же данными не подменит сессиям набор хуков.
    const hooksText = JSON.stringify(hookSettings(), null, 2);
    const settingsName = `claude-hooks-${await contentHash(hooksText)}.json`;
    const settings = `${paths.data}/${settingsName}`;
    const sessionsDir = `${paths.data}/sessions`;
    const projects = `${paths.home}/.claude/projects`;
    // События несут cwd и имена инструментов, конфиг MCP - адрес сервера сессии: каталог 0700 и файлы 0600, как в ai-cyborg (events-store.ts).
    await fs.mkdir(sessionsDir, { private: true });
    // Атомарно (writeText): соседний инстанс пишет тот же файл, а запускающийся claude не должен прочитать обрезанный.
    const writeSettings = (): Promise<void> => fs.writeText(settings, hooksText, { private: true });
    await writeSettings();
    for (const entry of await fs.list(paths.data).catch(() => [])) {
      if (entry.name === settingsName || !SETTINGS_NAME.test(entry.name)) continue;
      const file = `${paths.data}/${entry.name}`;
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > ORPHAN_AGE_MS) await fs.remove(file).catch(() => undefined);
    }

    // Имя файла - от устойчивого id сессии потребителя, а не от pid приложения: подхваченная после перезапуска сессия находит свой файл.
    const eventsFile = (sessionId: string): string => {
      if (!SESSION_ID.test(sessionId)) throw new Error(`id сессии не годится для имени файла: ${sessionId}`);
      return `${sessionsDir}/${sessionId}.jsonl`;
    };
    const mcpFile = (sessionId: string): string => `${eventsFile(sessionId).slice(0, -'.jsonl'.length)}.mcp.json`;

    for (const entry of await fs.list(sessionsDir).catch(() => [])) {
      const file = `${sessionsDir}/${entry.name}`;
      const stat = await fs.stat(file).catch(() => undefined);
      if (entry.kind === 'file' && stat && Date.now() - stat.mtimeMs > ORPHAN_AGE_MS) await fs.remove(file).catch(() => undefined);
    }

    const sessions = new Map<string, Tracked>();
    const inputs = inputStates(fs, sessionsDir, eventsFile);
    const builtins = builtinPlugins(ctx.os);

    const agent: Agent = {
      async facts() {
        const result = await ctx.os.process?.run('$SHELL', ['-lc', 'claude --version']).catch(() => undefined);
        const version = result?.code === 0 ? /\d+\.\d+\.\d+/.exec(result.stdout)?.[0] : undefined;
        return {
          id: 'claude-code',
          title: 'Claude Code',
          found: result?.code === 0,
          ...(version !== undefined && { version }),
          capabilities: { resume: true, history: true, events: true, models: MODELS, efforts: EFFORTS, input: true },
        };
      },
      async launch(request) {
        const file = eventsFile(request.sessionId);
        // Аргументы проверяются до первой записи на диск: негодный resumeId не оставляет файлов.
        const mcp = request.tools ? mcpFile(request.sessionId) : undefined;
        claudeArgs(request, mcp);
        // Мод - украшение строки режима: не записался на диск - сессия идёт без него.
        const mods = await builtins.dirs().catch((error: unknown) => {
          ctx.log(`встроенный мод не подключён: ${String(error)}`, 'warn');
          return [];
        });
        const args = claudeArgs(request, mcp, mods);
        const resumed = request.resumeId === undefined ? undefined : await resumeCwd(fs, projects, request.cwd, request.resumeId);
        await writeSettings();
        // Хук дописывает в этот файл (`>>`), режим остаётся.
        await fs.writeText(file, '', { private: true });
        inputs.drop(request.sessionId);
        if (request.tools && mcp !== undefined) await fs.writeText(mcp, JSON.stringify(mcpConfig(request.tools.url)), { private: true });
        // Файл создан пустым при запуске: первая подписка читает его с начала, события до взвода наблюдателя не теряются (FR-5003).
        sessions.set(request.sessionId, { offset: 0, cwd: request.cwd, resume: request.resumeId !== undefined, ...(resumed !== undefined && resumed !== request.cwd && { resumed }) });
        // Окружение claude - только названное здесь и в правиле `launch`: ядро добавляет PATH, HOME, локаль и ничего из окружения приложения,
        // поэтому унаследованные CLAUDE*, CYBORG_CWD и прочие переменные родительской сессии до claude не доходят.
        return {
          program: '$SHELL',
          args: ['-lc', LAUNCH_SCRIPT, 'cyborg', ...args],
          cwd: request.cwd,
          env: { CYBORG_EVENTS: file, CYBORG_SETTINGS: settings, ...(request.tools && { CYBORG_MCP_TOKEN: request.tools.token }) },
        };
      },
      watch(sessionId, onEvent) {
        const quiet = waitAfterStop(onEvent, STOP_QUIET_MS);
        const file = eventsFile(sessionId);
        const name = file.slice(sessionsDir.length + 1);
        const state = sessions.get(sessionId) ?? { resume: false };
        sessions.set(sessionId, state);
        let busy = false;
        let again = false;
        let closed = false;
        const emit = (line: string): void => {
          let hook: HookEvent;
          try {
            hook = JSON.parse(line) as HookEvent;
          } catch {
            return;
          }
          // Любое событие хука, даже не дошедшее до контракта, значит «сессия не молчит». Кроме конца субагента: служебные приходят и после Stop,
          // и отложенное «ждёт» пропало бы.
          if (hook.hook_event_name !== 'SubagentStop') quiet.touch();
          for (const event of translate(hook, state.cwd)) {
            if (event.type === 'cwd') state.cwd = event.cwd;
            quiet.listener(event);
          }
        };
        // Хук может дописывать строку прямо сейчас: сдвиг только до последнего полного перевода строки, хвост придёт следующим событием.
        const pull = async (): Promise<void> => {
          if (busy) {
            again = true;
            return;
          }
          busy = true;
          try {
            for (;;) {
              if (closed) return;
              const from = state.offset ?? (await fs.stat(file)).size;
              state.offset = from;
              const slice = await fs.readSlice(file, from, SLICE_BYTES);
              const end = slice.text.lastIndexOf('\n') + 1;
              if (end === 0) break;
              const whole = slice.text.slice(0, end);
              state.offset = from + new TextEncoder().encode(whole).length;
              for (const line of whole.split('\n')) if (line.trim()) emit(line);
              if (slice.bytes < SLICE_BYTES) break;
            }
          } catch {
            // Файл убрал ended или его ещё нет: следующее изменение попробует снова.
          } finally {
            busy = false;
            if (again) {
              again = false;
              void pull();
            }
          }
        };
        // Наблюдатель взводится позже возврата вызова (на macOS - на следующем витке цикла): запись между чтением и взводом события не даёт,
        // поэтому после взвода файл читается ещё раз. Чтение идёт по смещению и повторное безопасно.
        const watching: Promise<Disposable | undefined> = Promise.resolve()
          .then(() => {
            // До чтения файла: дерево продолженной сессии сразу в её worktree, события claude приходят после.
            if (!closed && state.resumed !== undefined) {
              quiet.listener({ type: 'cwd', cwd: state.resumed });
              delete state.resumed;
            }
            return pull();
          })
          .then(() =>
            fs.watch(sessionsDir, (names) => {
              if (names.length === 0 || names.includes(name)) void pull();
            }),
          )
          .then((watcher) => {
            void pull();
            return watcher;
          })
          .catch(() => undefined);
        return {
          dispose: () => {
            closed = true;
            quiet.dispose();
            void watching.then((w) => w?.dispose());
          },
        };
      },
      acceptsInput: (sessionId) => inputs.accepts(sessionId),
      onInput: (sessionId, listener) => inputs.watch(sessionId, listener),
      async ended(sessionId, exit) {
        const file = eventsFile(sessionId);
        inputs.drop(sessionId);
        const state = sessions.get(sessionId);
        sessions.delete(sessionId);
        const journal = await fs.readText(file).catch(() => '');
        await fs.remove(file).catch(() => undefined);
        await fs.remove(mcpFile(sessionId)).catch(() => undefined);
        // 127 - оболочка входа не нашла claude в своём PATH.
        if (exit.code === 127) return { kind: 'notFound', message: 'claude не найден в PATH оболочки входа' };
        // Без текста ошибок: просили продолжить, claude вышел с ошибкой и не дошёл до SessionStart - журнал сессии он не принял.
        if (state?.resume && exit.signal === undefined && exit.code > 0 && !startedSession(journal)) {
          return { kind: 'resumeFailed', message: `claude завершился, не продолжив сессию: журнал сессии не найден или не читается (код ${String(exit.code)})` };
        }
        return null;
      },
      history: (cwd) => listHistory(fs, projects, cwd),
    };
    ctx.contracts.provide('cyborg.agent', '1.2', agent);

    // Список и удаление по каталогу: вид «Сессии проекта» (history:list, history:delete) строится на них, когда появится cyborg.projects.
    ctx.commands.register('agent-claude-code.history.list', (cwd) => (typeof cwd === 'string' ? listHistory(fs, projects, cwd) : []));
    ctx.commands.register('agent-claude-code.history.named', (cwd, ids) => namedHistory(fs, projects, cwd, ids));
    ctx.commands.register('agent-claude-code.history.facts', (cwd, id) => sessionFacts(fs, projects, cwd, id));
    ctx.commands.register('agent-claude-code.history.delete', (cwd, ids) => deleteSessions(fs, projects, cwd, ids));
    // Встроенные моды сессий: окно «Расширения» (T-39) показывает и переключает их этими командами, файлы плагина не читая.
    ctx.commands.register('agent-claude-code.builtins.list', () => builtins.list());
    ctx.commands.register('agent-claude-code.builtins.set', (name, enabled) => builtins.set(name, enabled));
    registerClaudeMd(ctx);
    return undefined;
  },
};

export default plugin;
