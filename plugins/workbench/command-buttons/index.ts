// Кнопки-команды (фича 12): полоса под терминалом сессии (`cyborg.session-bar`, рисует `sessions`), сочетания клавиш, подстановки, окно «Кнопки»,
// промпты кнопок запуска сессий (`cyborg.prompts`, берёт `trackers`). Общий набор («Все проекты») и промпты - файлы каталога данных плагина.
// Слой проекта лежит в `.cyborg/project.json`, файлом владеет `projects` (задача dex-it/cyborg-plugins#116): пока его нет, слой пуст и в окне недоступен.

import type { PluginContext, PluginModule, Remote } from '@cyborg-harness/contracts';
import type { GitV11, SessionsV12 } from '@cyborg-plugins/contracts';
import { CommandBar, EDIT_ITEM } from './bar.ts';
import type { CommandsConfig } from './commands.ts';
import { Hotkeys, PRESS_COMMAND } from './hotkeys.ts';
import { promptTemplate } from './prompts.ts';
import { ButtonsService, NOT_OPEN, type ProjectLayer } from './service.ts';
import { CommandStore, PromptStore } from './stores.ts';
import { sessionValues, type SessionPlace, type ValueSources } from './values.ts';

/** Соответствие каналов владельца в ai-cyborg и команд плагина; проверяется тестом. */
export const CHANNELS = {
  'commands:load': 'command-buttons.commands-load',
  'commands:save': 'command-buttons.commands-save',
  'buttons:save': 'command-buttons.buttons-save',
  'prompts:load': 'command-buttons.prompts-load',
  'config:reveal': 'command-buttons.config-reveal',
} as const;

export const COMMANDS_FILE = 'commands.json';
export const PROMPTS_FILE = 'prompts.json';

/** Что окно сообщает о несохранённой правке и получает обратно, если человек передумал закрывать. */
export interface WindowDraft {
  readonly layer: 'global' | 'workspace';
  readonly commands: unknown;
  readonly prompts: unknown;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const underRoot = (root: string, path: string): boolean => path === root || path.startsWith(`${root.replace(/\/+$/, '')}/`);

const plugin: PluginModule = {
  async activate(ctx: PluginContext) {
    const mac = process.platform === 'darwin';
    const commandStore = new CommandStore(ctx.os.fs, `${ctx.os.paths.data}/${COMMANDS_FILE}`);
    const promptStore = new PromptStore(ctx.os.fs, `${ctx.os.paths.data}/${PROMPTS_FILE}`);
    const sessions = (): Remote<SessionsV12> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
    // Слой проекта (`FileLayer` 'workspace' - имя из ai-cyborg): появится вместе с файлом проекта (#116).
    const project: ProjectLayer = {
      name: () => null,
      load: () => undefined,
      save: () => Promise.reject(new Error(NOT_OPEN)),
    };
    const service = new ButtonsService({
      commands: commandStore,
      prompts: promptStore,
      project,
      mac,
    });

    const listeners = new Set<() => void>();
    const changed = (): void => {
      for (const listener of [...listeners]) listener();
    };
    const cwds = new Map<string, string>();
    const exited = new Set<string>();

    async function place(sessionId: string): Promise<SessionPlace | undefined> {
      const info = (await sessions()?.list?.())?.find((s) => s.id === sessionId);
      if (!info) return undefined;
      return { start: info.cwd, cwd: cwds.get(sessionId) ?? info.cwd, ...(info.remote && { remote: info.remote }) };
    }
    async function branch({ cwd, remote }: SessionPlace): Promise<string | null> {
      try {
        if (remote) {
          // Ветка клона на хосте: корень и ветку читает демон (`remote-sessions.fs`).
          const dir = remote.roots.some((root) => underRoot(root, cwd)) ? cwd : remote.roots[0];
          if (dir === undefined) return null;
          const root = await ctx.commands.run('remote-sessions.fs', remote.resumeId, 'root', dir);
          return typeof root === 'string' ? ((await ctx.commands.run('remote-sessions.fs', remote.resumeId, 'branch', root)) as string | null) : null;
        }
        const git = ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
        if (typeof git?.branch !== 'function') return null;
        const root = await git.root(cwd);
        return root === null ? null : await git.branch(root);
      } catch (error) {
        ctx.log(`ветка ${cwd}: ${messageOf(error)}`, 'warn');
        return null;
      }
    }
    const sources: ValueSources = {
      place,
      labels: async (sessionId) => (await sessions()?.labels(sessionId)) ?? null,
      branch,
      lookups: () => ctx.contracts.all('cyborg.pr-lookup', 1).map((provider) => (request) => provider.impl.find(request)),
    };

    const bar = new CommandBar({
      mac,
      isExited: (sessionId) => exited.has(sessionId),
      async send(sessionId, text) {
        const contract = sessions();
        if (!contract) throw new Error('сессии недоступны');
        await contract.send(sessionId, text);
      },
      values: (sessionId, needs) => sessionValues(sources, sessionId, needs),
      changed,
    });
    ctx.subscriptions.add({ dispose: () => bar.dispose() });

    // Сочетания действуют, пока на экране есть сессия.
    const hotkeys = new Hotkeys(ctx.keys);
    let shown: string | null = null;
    const applyKeys = async (): Promise<void> => bar.setKeyProblems(await hotkeys.apply(shown === null ? [] : bar.commands));

    async function load(): Promise<CommandsConfig & { projectName: string | null }> {
      const global = await commandStore.read();
      return { global: global.raw, ...(global.problem && { globalProblem: global.problem }), workspace: project.load(), projectName: project.name() };
    }
    async function reload(): Promise<void> {
      if (bar.setConfig(await load())) await applyKeys();
    }
    const later = (job: () => Promise<unknown>): void => void job().catch((error: unknown) => ctx.log(messageOf(error), 'warn'));

    // Окно «Кнопки». Крестик шапки модального окна закрывает его без вопроса виду, поэтому правка, о которой вид сообщил, переспрашивается здесь.
    let draft: WindowDraft | null = null;
    let open: Promise<void> | undefined;
    async function confirm(message: string): Promise<boolean> {
      const answer = await ctx.dialogs.show({ kind: 'ask', title: 'Кнопки', message, buttons: [{ id: 'yes', label: 'Да' }, { id: 'no', label: 'Нет' }] });
      return answer === 'yes';
    }
    const setUnsaved = async (n: number): Promise<void> => {
      if (typeof ctx.window.setUnsaved === 'function') await ctx.window.setUnsaved(n);
    };
    async function showWindow(label: string | undefined): Promise<void> {
      let restore: WindowDraft | null = null;
      for (;;) {
        draft = null;
        await ctx.views.modal('buttons', { title: 'Кнопки', data: { mac, ...(label !== undefined && { label }), ...(restore && { restore }) }, size: { width: 900, height: 640 }, escape: 'view' });
        const left = draft as WindowDraft | null;
        if (!left || (await confirm('Закрыть без сохранения?'))) break;
        restore = left;
      }
      draft = null;
      await setUnsaved(0);
      await reload();
    }
    ctx.commands.register('command-buttons.edit', async (label) => {
      open ??= showWindow(typeof label === 'string' ? label : undefined).finally(() => (open = undefined));
      await open;
    });
    ctx.commands.register('command-buttons.unsaved', async (value) => {
      draft = typeof value === 'object' && value !== null ? (value as WindowDraft) : null;
      await setUnsaved(draft ? 1 : 0);
    });
    ctx.commands.register('command-buttons.confirm', (message) => confirm(String(message)));

    ctx.commands.register(CHANNELS['commands:load'], load);
    ctx.commands.register(CHANNELS['prompts:load'], () => promptStore.read());
    ctx.commands.register(CHANNELS['commands:save'], async (text, scope) => {
      const reply = await service.saveText(text, scope);
      await reload();
      return reply;
    });
    ctx.commands.register(CHANNELS['buttons:save'], async (request) => {
      const reply = await service.save(request);
      if (!reply.error) draft = null;
      await reload();
      return reply;
    });
    ctx.commands.register(CHANNELS['config:reveal'], async (kind) => {
      if (kind !== 'commands-global' && kind !== 'prompts') throw new Error('Показать можно общий файл кнопок или файл промптов');
      if (typeof ctx.os.shell?.openPath !== 'function') throw new Error('открыть каталог нельзя: нет права shell');
      await ctx.os.fs.mkdir(ctx.os.paths.data);
      await ctx.os.shell.openPath(ctx.os.paths.data);
    });

    async function press(sessionId: string, itemId: string): Promise<void> {
      if (itemId === EDIT_ITEM) {
        later(() => ctx.commands.run('command-buttons.edit'));
        return;
      }
      await bar.press(sessionId, itemId);
    }
    ctx.commands.register(PRESS_COMMAND, async (label) => {
      if (shown !== null) await press(shown, String(label));
    });

    ctx.contracts.provide('cyborg.session-bar', '1.0', {
      state: async (sessionId) => bar.state(sessionId),
      press,
      async shown(sessionId) {
        if (sessionId === shown) return;
        shown = sessionId;
        await applyKeys();
      },
      onChange(listener) {
        listeners.add(listener);
        return { dispose: () => void listeners.delete(listener) };
      },
    });
    ctx.contracts.provide('cyborg.prompts', '1.0', {
      template: async (id) => promptTemplate(id, await promptStore.load()),
    });

    const contract = sessions();
    if (contract) {
      ctx.subscriptions.add(
        await contract.onChange(({ sessionId, change }) => {
          if (change.type === 'cwd') cwds.set(sessionId, change.cwd);
          else if (change.type === 'exit') exited.add(sessionId);
        }),
      );
    }
    ctx.subscriptions.add(ctx.window.onFocusChange((focused) => void (focused && later(reload))));
    later(reload);
  },
};

export default plugin;
