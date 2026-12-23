// Кнопки-команды (фича 12): полоса под терминалом сессии (`cyborg.session-bar`, рисует `sessions`), сочетания клавиш, подстановки, окно «Кнопки»,
// промпты кнопок запуска сессий (`cyborg.prompts`, берёт `trackers`). Общий набор («Все проекты») и промпты - файлы каталога данных плагина.
// Слой проекта - раздел `commands` файла `.cyborg/project.json`, файлом владеет `projects` (`cyborg.projects` 1.1); без него слой пуст и в окне недоступен.
// Сессии правят кнопки инструментами `cyborg.agent-tool`; что записано, видно у полосы вызвавшей сессии с «Отменить».
// Действия (фича 22): консольные команды кнопок и пунктов дерева с одобрением человека (`actions-host.ts`), поставщик `cyborg.tree-actions`.

import type { PluginContext, PluginModule, Remote } from '@cyborg-harness/contracts';
import type { GitV11, ProjectsV11, SessionBarDraft, SessionsV12 } from '@cyborg-plugins/contracts';
import { ActionApprovals } from './action-approvals.ts';
import { ActionStore } from './action-store.ts';
import { createActionsHost } from './actions-host.ts';
import { buttonAgentTool } from './agent-tools.ts';
import { CommandBar, freshKey, type WindowRequest } from './bar.ts';
import type { ActionsConfig } from './commands.ts';
import { Hotkeys, PRESS_COMMAND } from './hotkeys.ts';
import { launchState } from './launch.ts';
import { launchTemplate, promptTemplate } from './prompts.ts';
import { projectLayer } from './project-layer.ts';
import { ButtonsService, type ButtonsNotice, type LayerSnapshot } from './service.ts';
import { ActionFile, CommandStore, PromptStore } from './stores.ts';
import { sessionValues, type SessionPlace, type ValueSources } from './values.ts';

/** Соответствие каналов владельца в ai-cyborg и команд плагина; проверяется тестом. */
export const CHANNELS = {
  'commands:load': 'command-buttons.commands-load',
  'commands:save': 'command-buttons.commands-save',
  'buttons:save': 'command-buttons.buttons-save',
  'prompts:load': 'command-buttons.prompts-load',
  'config:reveal': 'command-buttons.config-reveal',
  'actions:approved': 'command-buttons.actions-approved',
  'actions:jobs': 'command-buttons.jobs',
  'actions:stop': 'command-buttons.job-stop',
  'actions:close': 'command-buttons.job-close',
} as const;

export const COMMANDS_FILE = 'commands.json';
export const PROMPTS_FILE = 'prompts.json';
export const ACTIONS_FILE = 'actions.json';
export const APPROVALS_FILE = 'action-approvals.json';

/** Что окно сообщает о несохранённой правке и получает обратно, если человек передумал закрывать. */
export interface WindowDraft {
  readonly layer: 'global' | 'workspace';
  readonly commands: unknown;
  readonly prompts: unknown;
}

/** Ответ `commands:load`: оба слоя кнопок и действий и снимки, по которым «Сохранить» замечает правку файла снаружи. */
type Loaded = ActionsConfig & { projectName: string | null; projectId?: string; workspaceProblem?: string; snapshots: Record<'global' | 'workspace', LayerSnapshot> };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const underRoot = (root: string, path: string): boolean => path === root || path.startsWith(`${root.replace(/\/+$/, '')}/`);

const plugin: PluginModule = {
  async activate(ctx: PluginContext) {
    const mac = process.platform === 'darwin';
    const commandStore = new CommandStore(ctx.os.fs, `${ctx.os.paths.data}/${COMMANDS_FILE}`);
    const promptStore = new PromptStore(ctx.os.fs, `${ctx.os.paths.data}/${PROMPTS_FILE}`);
    const sessions = (): Remote<SessionsV12> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
    // Слой проекта (`FileLayer` 'workspace' - имя из ai-cyborg).
    const projects = (): Remote<ProjectsV11> | undefined => ctx.contracts.get('cyborg.projects', 1) as Remote<ProjectsV11> | undefined;
    const project = projectLayer(projects);
    // Полоса создаётся ниже, а пишет служба только после активации.
    let announce: (sessionId: string, notice: ButtonsNotice) => void = () => undefined;
    const approvals = new ActionApprovals(ctx.os.fs, `${ctx.os.paths.data}/${APPROVALS_FILE}`);
    const actionStore = new ActionStore({ commands: commandStore, actions: new ActionFile(ctx.os.fs, `${ctx.os.paths.data}/${ACTIONS_FILE}`), project });
    const service = new ButtonsService({
      commands: commandStore,
      prompts: promptStore,
      project,
      actions: actionStore,
      approvals,
      mac,
      announce: (sessionId, notice) => announce(sessionId, notice),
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

    // Вопрос о выходе: правка окна «Кнопки» - несохранённая, идущие команды - отдельным счётом («Фоновых команд: N», ядро rc.16).
    // Ядро без `setRunning` знает только несохранённую правку: там команды идут тем же счётом с пояснением.
    let draft: WindowDraft | null = null;
    const tellQuit = async (): Promise<void> => {
      const running = actions.jobs.count();
      const separate = typeof ctx.window.setRunning === 'function';
      if (separate) await ctx.window.setRunning(running);
      if (typeof ctx.window.setUnsaved !== 'function') return;
      const mixed = separate ? 0 : running;
      await ctx.window.setUnsaved((draft ? 1 : 0) + mixed, mixed ? `идут фоновые команды: ${String(mixed)}, выход их остановит` : undefined);
    };
    const actions = createActionsHost(ctx, {
      store: actionStore,
      approvals,
      mac,
      sources,
      isExited: (sessionId) => exited.has(sessionId),
      busyChanged: () => void tellQuit().catch((error: unknown) => ctx.log(messageOf(error), 'warn')),
    });

    const bar = new CommandBar({
      mac,
      run: (sessionId, label) => actions.press(sessionId, label),
      isExited: (sessionId) => exited.has(sessionId),
      async send(sessionId, text) {
        const contract = sessions();
        if (!contract) throw new Error('сессии недоступны');
        await contract.send(sessionId, text);
      },
      values: (sessionId, needs) => sessionValues(sources, sessionId, needs),
      changed,
      openWindow: (request) => later(() => openWindow(request)),
      async disable(label) {
        const reply = await service.apply({ op: 'disable', place: 'bar', layer: 'workspace', label, disabled: true });
        await reload();
        return reply;
      },
      async undo(id) {
        const reply = await service.undo(id);
        await written();
        return reply;
      },
    });
    announce = (sessionId, notice) => bar.announce(sessionId, notice);
    ctx.subscriptions.add({ dispose: () => bar.dispose() });

    // Сочетания действуют, пока на экране есть сессия.
    const hotkeys = new Hotkeys(ctx.keys);
    let shown: string | null = null;
    const applyKeys = async (): Promise<void> => bar.setKeyProblems(await hotkeys.apply(shown === null ? [] : bar.commands));

    async function load(): Promise<Loaded> {
      const { config, project: current, snapshots } = await actionStore.load();
      // Негодный файл проекта называется один раз - как `workspaceProblem`.
      const { workspaceActionsProblem, ...rest } = config;
      return {
        ...rest,
        ...(workspaceActionsProblem && workspaceActionsProblem !== current?.problem && { workspaceActionsProblem }),
        projectName: current?.name ?? null,
        ...(current && { projectId: current.id }),
        ...(current?.problem && { workspaceProblem: current.problem }),
        snapshots,
      };
    }
    // Карточки трекеров перечитывают свои кнопки запуска, когда меняется prompts.json.
    const launchListeners = new Set<() => void>();
    let promptsSeen: string | undefined;
    async function reload(): Promise<void> {
      if (bar.setConfig(await load())) {
        await applyKeys();
        actions.changed();
      }
      const now = JSON.stringify((await promptStore.read()).raw ?? null);
      const changedPrompts = promptsSeen !== undefined && promptsSeen !== now;
      promptsSeen = now;
      if (changedPrompts) for (const listener of [...launchListeners]) listener();
    }
    const later = (job: () => Promise<unknown>): void => void job().catch((error: unknown) => ctx.log(messageOf(error), 'warn'));
    /** Кнопки записаны не окном: полоса перечитывает файлы, открытое окно - тоже. */
    async function written(): Promise<void> {
      await reload();
      if (open) await ctx.views.channel('buttons').post({ type: 'changed', fresh: bar.fresh });
    }

    // Окно «Кнопки». Крестик шапки модального окна закрывает его без вопроса виду, поэтому правка, о которой вид сообщил, переспрашивается здесь.
    let open: Promise<void> | undefined;
    async function confirm(message: string): Promise<boolean> {
      const answer = await ctx.dialogs.show({ kind: 'ask', title: 'Кнопки', message, buttons: [{ id: 'yes', label: 'Да' }, { id: 'no', label: 'Нет' }] });
      return answer === 'yes';
    }
    async function showWindow(request: WindowRequest): Promise<void> {
      let restore: WindowDraft | null = null;
      for (;;) {
        draft = null;
        await ctx.views.modal('buttons', { title: 'Кнопки', data: { mac, request, fresh: bar.fresh, ...(restore && { restore }) }, size: { width: 900, height: 640 }, escape: 'view' });
        const left = draft as WindowDraft | null;
        if (!left || (await confirm('Закрыть без сохранения?'))) break;
        restore = left;
      }
      draft = null;
      await tellQuit();
      await reload();
    }
    async function openWindow(request: WindowRequest): Promise<void> {
      open ??= showWindow(request).finally(() => (open = undefined));
      await open;
    }
    ctx.commands.register('command-buttons.edit', (label) => openWindow(typeof label === 'string' ? { label } : {}));
    ctx.commands.register('command-buttons.seen', (key) => bar.seen(String(key)));
    ctx.commands.register('command-buttons.unsaved', async (value) => {
      draft = typeof value === 'object' && value !== null ? (value as WindowDraft) : null;
      await tellQuit();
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

    ctx.commands.register(CHANNELS['actions:approved'], async (texts) => {
      if (!Array.isArray(texts) || texts.length > 200 || texts.some((t) => typeof t !== 'string')) throw new Error('Некорректные аргументы actions:approved');
      return Promise.all((texts as string[]).map((t) => approvals.has(t)));
    });
    ctx.commands.register(CHANNELS['actions:jobs'], () => actions.jobs.list());
    ctx.commands.register(CHANNELS['actions:stop'], (id) => actions.jobs.stop(Number(id)));
    ctx.commands.register(CHANNELS['actions:close'], (id) => actions.jobs.close(Number(id)));

    const press = (sessionId: string, itemId: string): Promise<void> => bar.press(sessionId, itemId);
    ctx.commands.register(PRESS_COMMAND, async (label) => {
      if (shown !== null) await press(shown, String(label));
    });

    ctx.contracts.provide('cyborg.session-bar', '1.2', {
      state: async (sessionId) => bar.state(sessionId),
      press,
      seen: async (itemId: string) => bar.seen(freshKey('bar', itemId)),
      expand: (sessionId: string, text: string) => bar.expand(sessionId, text),
      draft: async (button: SessionBarDraft) => bar.draft(button),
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
    // Сбой перечитывания записи не отменяет: агенту отвечают об успехе, причина - в журнале.
    ctx.contracts.provide('cyborg.agent-tool', '1.0', buttonAgentTool(service, () => written().catch((error: unknown) => ctx.log(messageOf(error), 'warn'))));
    ctx.contracts.provide('cyborg.tree-actions', '1.0', actions.tree);
    ctx.contracts.provide('cyborg.prompts', '1.0', {
      template: async (id) => promptTemplate(id, await promptStore.load()),
    });
    ctx.contracts.provide('cyborg.launch-buttons', '1.0', {
      state: async () => launchState((await promptStore.read()).raw),
      template: async (place, label) => launchTemplate(place, label, await promptStore.load()),
      onChange(listener) {
        launchListeners.add(listener);
        return { dispose: () => void launchListeners.delete(listener) };
      },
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
    // Выбран другой проект или изменён его файл: у полосы свой набор проекта.
    const owner = projects();
    if (owner) ctx.subscriptions.add(await owner.onChange(() => later(reload)));
    ctx.subscriptions.add(ctx.window.onFocusChange((focused) => void (focused && later(reload))));
    later(reload);
  },
};

export default plugin;
