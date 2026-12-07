import type { PluginContext, PluginModule, Remote, Subscription } from '@cyborg-harness/contracts';
import type { ProjectBadge, ProjectBadges, ProjectsChange, ProjectsV11 } from '@cyborg-plugins/contracts';
import { dotText, dotTitle, type DotLevel, type PassportView } from './model.ts';
import { PassportService, type PassportProject } from './service.ts';

// Плагин project-passport: паспорт проекта (ai-cyborg, фича 20) - хватает ли репозитория агенту. Двенадцать способностей, файлы `.cyborg/passport/*.md` -
// указатели на документы проекта. Точку у проекта рисует `projects` по вкладу `cyborg.project-badge`, окно - модальное окно плагина.
// Каналы ai-cyborg -> команды: passport:view -> project-passport.view, passport:act -> project-passport.act, passport:changed -> сообщение `{ changed }` виду.
// Проверка идёт, когда спрашивают точку (выбор проекта) и открывают окно; таймера нет.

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

    const reg = (name: string, handler: (...args: unknown[]) => unknown): void => void ctx.subscriptions.add(ctx.commands.register(name, handler));
    reg('project-passport.view', async (projectId) => {
      const view = await service.view(projectId);
      remember(view);
      return view;
    });
    reg('project-passport.act', async (projectId, action) => {
      const view = await service.act(projectId, action);
      remember(view);
      return view;
    });
    return undefined;
  },
};

export default plugin;
