import type { AgentTool, AgentToolSession, PluginContext, PluginModule, Remote, SessionEvent, Subscription } from '@cyborg-harness/contracts';
import type { ProjectBadge, ProjectBadges, ProjectsChange, ProjectsV11, SessionsV12 } from '@cyborg-plugins/contracts';
import { NO_CLAUDE_TEXT, NO_SESSIONS_TEXT, PassportAgent } from './agent.ts';
import { dotText, dotTitle, type DotLevel, type PassportView } from './model.ts';
import { PassportService, type PassportProject } from './service.ts';
import { sessionTree } from './tree.ts';

// Плагин project-passport: паспорт проекта (ai-cyborg, фича 20) - хватает ли репозитория агенту. Двенадцать способностей, файлы `.cyborg/passport/*.md` -
// указатели на документы проекта. Точку у проекта рисует `projects` по вкладу `cyborg.project-badge`, окно - модальное окно плагина.
// Каналы ai-cyborg -> команды: passport:view -> project-passport.view, passport:act -> project-passport.act, passport:changed -> сообщение `{ changed }` виду.
// Проверка идёт, когда спрашивают точку (выбор проекта) и открывают окно; таймера нет.
// «Проверить агентом» и «Исправить» - вкладки `sessions` (их нет без этого плагина или без `claude`), инструменты агенту - `cyborg.agent-tool`.

/** Поставщик `cyborg.agent`, которым идут проба и настройка: нужен `claude` (FR-20013). */
const AGENT = 'agent-claude-code';

export const CHANNELS = { 'passport:view': 'project-passport.view', 'passport:act': 'project-passport.act' } as const;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface Dot {
  readonly level: DotLevel;
  readonly count: number;
}

const badgeOf = (level: DotLevel | 'checking', count: number): ProjectBadge => ({
  text: dotText(level, count),
  title: dotTitle(level, count),
  tone: level === 'gaps' ? 'warn' : level === 'clear' ? 'ok' : level === 'checking' ? 'busy' : 'muted',
});

const plugin: PluginModule = {
  activate(ctx: PluginContext) {
    const projects = (): Remote<ProjectsV11> => {
      const found = ctx.contracts.get('cyborg.projects', 1) as Remote<ProjectsV11> | undefined;
      if (typeof found?.markedRepo !== 'function') throw new Error('Нужен плагин projects с контрактом cyborg.projects 1.1');
      return found;
    };
    const service = new PassportService({
      fs: ctx.os.fs,
      project: async (id): Promise<PassportProject | null> => (await projects().list()).find((p) => p.id === id) ?? null,
      marked: (id) => projects().markedRepo(id),
      setMain: async (id, repo) => void (await ctx.commands.run('projects.set-main', id, repo)),
    });

    /** Последний посчитанный итог точки; нет записи - паспорт проекта ещё не проверен после перемены. */
    const dots = new Map<string, Dot>();
    /** Номер идущей проверки проекта: новый запуск заменяет прежний, остаётся результат последнего (FR-20003). */
    const running = new Map<string, number>();
    let started = 0;
    const listeners = new Set<(projectId: string) => void>();
    const emit = (projectId: string): void => {
      for (const listener of [...listeners]) {
        try {
          listener(projectId);
        } catch (error) {
          ctx.log(`слушатель точки паспорта: ${messageOf(error)}`, 'warn');
        }
      }
    };
    const remember = (view: PassportView): void => {
      const before = dots.get(view.projectId);
      dots.set(view.projectId, { level: view.level, count: view.count });
      if (before?.level !== view.level || before.count !== view.count) emit(view.projectId);
    };
    const check = (projectId: string): void => {
      if (running.has(projectId)) return;
      const mine = ++started;
      running.set(projectId, mine);
      const last = (): boolean => running.get(projectId) === mine && running.delete(projectId);
      void service.view(projectId).then(
        (view) => {
          if (last()) remember(view);
        },
        (error: unknown) => {
          if (!last()) return;
          ctx.log(`паспорт проекта ${projectId} не проверен: ${messageOf(error)}`, 'warn');
          dots.set(projectId, { level: 'unchecked', count: 0 });
          emit(projectId);
        },
      );
    };
    const forget = (projectId: string): void => {
      running.delete(projectId);
      dots.delete(projectId);
    };
    const invalidate = (projectId: string): void => {
      forget(projectId);
      emit(projectId);
      void ctx.views.channel('passport').post({ changed: projectId }).catch(() => undefined);
    };

    const badges: ProjectBadges = {
      badge: async (projectId) => {
        const known = dots.get(projectId);
        if (known) return badgeOf(known.level, known.count);
        check(projectId);
        return badgeOf('checking', 0);
      },
      open: async (projectId) => {
        const project = await service.project(projectId);
        forget(projectId);
        check(projectId);
        // Окно живёт, пока его не закрыл человек: ждать его закрытия в вызове контракта нечего.
        void ctx.views
          .modal('passport', { title: `Паспорт проекта: ${project.name}`, data: { projectId, name: project.name }, size: { width: 760, height: 640 } })
          .catch((error: unknown) => ctx.log(`окно паспорта не открылось: ${messageOf(error)}`, 'warn'));
      },
      onChange: (listener): Subscription => {
        listeners.add(listener);
        return { dispose: () => void listeners.delete(listener) };
      },
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.project-badge', '1.0', badges));

    // Выбор и правка проекта: прежний итог точки больше не годится (FR-20003).
    const changed = (change: ProjectsChange): void => {
      if (change.projectId === null) return;
      if (change.type === 'removed') forget(change.projectId);
      else invalidate(change.projectId);
    };
    void projects()
      .onChange(changed)
      .catch?.((error: unknown) => ctx.log(`подписка на проекты не взялась: ${messageOf(error)}`, 'warn'));

    const sessions = (): Remote<SessionsV12> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
    /** Рабочий каталог вкладки по событиям `sessions`: уход в worktree виден здесь. */
    const cwds = new Map<string, string>();
    let watching: Promise<unknown> | undefined;
    const onSession = ({ sessionId, change }: SessionEvent): void => {
      if (change.type === 'cwd') cwds.set(sessionId, change.cwd);
      if (change.type === 'exit') {
        cwds.delete(sessionId);
        agent.sessionEnded(sessionId);
      }
    };
    const agent: PassportAgent = new PassportAgent({
      service,
      fs: ctx.os.fs,
      unavailable: async () => {
        if (typeof sessions()?.create !== 'function') return NO_SESSIONS_TEXT;
        const provider = ctx.contracts.all('cyborg.agent', 1).find((p) => p.pluginId === AGENT);
        if (!provider) return NO_CLAUDE_TEXT;
        try {
          return (await provider.impl.facts()).found ? null : NO_CLAUDE_TEXT;
        } catch (error) {
          ctx.log(`${AGENT}: ${messageOf(error)}`, 'warn');
          return NO_CLAUDE_TEXT;
        }
      },
      create: async (plan) => {
        const registry = sessions();
        if (!registry) throw new Error(NO_SESSIONS_TEXT);
        // Подписка до запуска: выход вкладки не должен потеряться.
        watching ??= Promise.resolve(registry.onChange(onSession));
        await watching;
        const { sessionId } = await registry.create({ cwd: plan.cwd, addDirs: plan.addDirs, prompt: plan.prompt, agent: AGENT });
        return sessionId;
      },
      reveal: async (sessionId) => {
        const registry = sessions();
        if (typeof registry?.reveal !== 'function') throw new Error(NO_SESSIONS_TEXT);
        await registry.reveal(sessionId);
      },
      tree: (sessionId, repo) => sessionTree(ctx.os.fs, repo, cwds.get(sessionId)),
      changed: (projectId) => invalidate(projectId),
    });
    const tool: AgentTool = {
      // `cyborg.agent-tool` 1.1: потребитель называет сессию; без неё инструментов нет, чтобы паспортные не увидела чужая вкладка.
      tools: (session?: AgentToolSession) => agent.tools(session?.sessionId),
      call: (name, input, session) => agent.call(name, input, session.sessionId),
    };
    ctx.subscriptions.add(ctx.contracts.provide('cyborg.agent-tool', '1.1', tool));

    const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(name, handler));
    const full = async (view: PassportView) => {
      remember(view);
      return { ...view, ...(await agent.status(view.projectId)) };
    };
    reg('project-passport.view', async (projectId) => full(await service.view(projectId)));
    reg('project-passport.act', async (projectId, action) => full(await service.act(projectId, action)));
    reg('project-passport.probe', async (projectId) => {
      const sessionId = await agent.probe(projectId);
      await sessions()?.reveal?.(sessionId);
      return sessionId;
    });
    reg('project-passport.fix', async (projectId, capability, repo) => {
      const sessionId = await agent.fix(projectId, capability, repo);
      await sessions()?.reveal?.(sessionId);
      return sessionId;
    });
    return undefined;
  },
};

export default plugin;
