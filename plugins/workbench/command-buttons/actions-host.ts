// Движок действий в главной части (фича 22): сведения о сессии и дереве для запуска, окно «Выполнить команду?», окно терминала (`cyborg.terminal`),
// фоновые команды и поставщик `cyborg.tree-actions` для дерева `files`. Всё, что называет вызывающий (строка, сессия, подпись), перепроверяется здесь.

import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { GitV11, ProjectsV11, SessionsV12, Terminal, TreeActionItem, TreeActionOutcome, TreeActions, TreeRowRequest, TreeScope } from '@cyborg-plugins/contracts';
import { ActionApprovals } from './action-approvals.ts';
import { ActionJobs, type JobView } from './action-jobs.ts';
import { findRecord, resolveActions, type ActionsView } from './action-layers.ts';
import { consentText, createActionRunner, REMOTE_CONSOLE, type RunnerDeps, type RunRequest } from './action-run.ts';
import type { ActionStore } from './action-store.ts';
import { checkRowPath, isInside, staticReason, treeValues, type SessionInfo, type ValueCtx, type ValuePorts } from './action-values.ts';
import { applicable } from './actions.ts';
import { taskValue, type SessionPlace, type ValueSources } from './values.ts';

export const JOBS_VIEW = 'jobs';
const CONSENT_TITLE = 'Выполнить команду?';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): string | undefined => (typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined);

export interface ActionsHostDeps {
  readonly store: ActionStore;
  readonly approvals: ActionApprovals;
  readonly mac: boolean;
  /** Те же источники, что у подстановок полосы. */
  readonly sources: ValueSources;
  readonly isExited: (sessionId: string) => boolean;
  /** Число идущих команд изменилось: пересчитать вопрос о выходе. */
  readonly busyChanged: () => void;
}

export interface ActionsHost {
  readonly jobs: ActionJobs;
  /** Консольная кнопка полосы; отказ - причиной. */
  press(sessionId: string, label: string): Promise<string | undefined>;
  readonly tree: TreeActions;
  /** Набор изменился: дерево перечитывает пункты. */
  changed(): void;
}

export function createActionsHost(ctx: PluginContext, deps: ActionsHostDeps): ActionsHost {
  const sessions = (): Remote<SessionsV12> | undefined => ctx.contracts.get('cyborg.sessions', 1) as Remote<SessionsV12> | undefined;
  const projects = (): Remote<ProjectsV11> | undefined => ctx.contracts.get('cyborg.projects', 1) as Remote<ProjectsV11> | undefined;
  const git = (): Remote<GitV11> | undefined => ctx.contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
  const terminal = (): Remote<Terminal> | undefined => ctx.contracts.get('cyborg.terminal', 1) as Remote<Terminal> | undefined;
  const later = (job: Promise<unknown>): void => void job.catch((error: unknown) => ctx.log(messageOf(error), 'warn'));

  const jobs = new ActionJobs({
    async spawn(args, cwd) {
      const spawn = ctx.os.process?.spawn;
      if (typeof spawn !== 'function') throw new Error('фоновые команды недоступны: ядро не даёт запускать процессы');
      // Правило `process` манифеста: `$SHELL -lc <закреплённая обёртка> cyborg-action`, дальше команда и значения.
      return spawn.call(ctx.os.process, '$SHELL', args, { cwd });
    },
    emit(_list: JobView[]) {
      // Списком канал не шлётся: хвосты вывода не помещаются в предел сообщения, вид берёт их командой.
      later(ctx.views.channel(JOBS_VIEW).post({ type: 'changed' }));
      deps.busyChanged();
    },
  });
  ctx.subscriptions.add({ dispose: () => jobs.killAll() });
  /** Показать панель; «уже идёт» называет уведомление, к которому прокрутить. */
  const reveal = (id?: number): void =>
    later(ctx.views.reveal(JOBS_VIEW).then(() => (id === undefined ? undefined : ctx.views.channel(JOBS_VIEW).post({ type: 'reveal', id }))));

  const stat = async (path: string): Promise<{ kind: string } | null> => {
    try {
      return await ctx.os.fs.stat(path);
    } catch {
      return null;
    }
  };

  async function summary(sessionId: string) {
    return (await sessions()?.list?.())?.find((s) => s.id === sessionId);
  }

  async function sessionInfo(sessionId: string): Promise<{ info: SessionInfo; place?: SessionPlace }> {
    const place = await deps.sources.place(sessionId);
    // Вкладки уже нет: действие ведёт себя как у завершённой сессии.
    if (!place) return { info: { id: sessionId, remote: false, exited: true, cwd: null, task: null, mr: null } };
    const labels = await deps.sources.labels(sessionId);
    return {
      place,
      info: { id: sessionId, remote: place.remote !== undefined, exited: deps.isExited(sessionId), cwd: place.cwd, task: taskValue(labels), mr: labels?.mr?.url ?? null },
    };
  }

  /** Корни дерева: репозитории проектов, а у сессии - корень git её каталога и корни проекта вокруг него; у удалённой - клоны на хосте. */
  async function rootsOf(place: SessionPlace | undefined): Promise<string[]> {
    if (place?.remote) return [...place.remote.roots];
    const owner = projects();
    const repos = typeof owner?.list === 'function' ? (await owner.list()).flatMap((p) => p.repos) : [];
    const own: string[] = [];
    if (place) {
      let top = place.cwd;
      const g = git();
      if (typeof g?.root === 'function') top = (await g.root(place.cwd).catch(() => null)) ?? place.cwd;
      own.push(top);
      if (typeof owner?.roots === 'function') {
        const repo = repos.filter((r) => isInside(top, r)).sort((a, b) => b.length - a.length)[0] ?? top;
        own.push(...(await owner.roots({ repo, root: top }).catch(() => [])).map((r) => r.path));
      }
    }
    return [...new Set([...repos, ...own])];
  }

  const ports: ValuePorts = {
    async branch(root, sessionId) {
      const place = sessionId === undefined ? undefined : await deps.sources.place(sessionId);
      return deps.sources.branch({ start: root, cwd: root, ...(place?.remote && { remote: place.remote }) });
    },
    async pr(repo, branch) {
      const lookups = deps.sources.lookups();
      if (!lookups.length) return { reason: 'PR/MR искать нечем: плагин трекеров не включён' };
      let reason = '';
      for (const find of lookups) {
        const found = await find({ repo, branch });
        if ('url' in found) return found;
        reason = found.reason;
      }
      return { reason };
    },
    async allows(path) {
      try {
        await ctx.os.fs.stat(path);
        return true;
      } catch (error) {
        return codeOf(error) === 'NotFound';
      }
    },
    exists: async (path) => (await stat(path)) !== null,
    realpath: (path) => ctx.os.fs.realpath(path),
  };

  const runnerDeps: RunnerDeps = {
    view: async (req) => resolveActions((await deps.store.load(req.projectId)).config, deps.mac),
    async ctx(req): Promise<ValueCtx> {
      const found = req.sessionId === undefined ? undefined : await sessionInfo(req.sessionId);
      return { place: req.place, roots: await rootsOf(found?.place), ...(found && { session: found.info }) };
    },
    ports,
    approvals: deps.approvals,
    async confirm(info) {
      // «Отмена» первой: она же ответ по Escape и при отсутствии окна; единственный путь к запуску - «Выполнить».
      const answer = await ctx.dialogs.show({
        kind: 'ask',
        title: CONSENT_TITLE,
        message: consentText(info),
        buttons: [{ id: 'cancel', label: 'Отмена' }, { id: 'run', label: 'Выполнить' }],
      });
      return answer === 'run';
    },
    platform: process.platform,
    shell: async () => (await ctx.os.env?.get('SHELL')) || '/bin/sh',
    dirExists: async (dir) => (await stat(dir))?.kind === 'dir',
    terminal: {
      async unavailable() {
        const window = terminal();
        return window === undefined ? 'окно терминала недоступно: нет плагина viewer' : window.unavailable();
      },
      async run(argv, cwd) {
        const window = terminal();
        if (window === undefined) return { error: 'окно терминала недоступно: нет плагина viewer' };
        // Сюда доходит только одобренный человеком текст (`action-run.ts`): второй вопрос поставщика не нужен. У поставщика 1.0 члена нет - спросит он сам.
        const reply = await (window.runTrusted ? window.runTrusted({ argv, cwd }) : window.run({ argv, cwd }));
        return 'error' in reply ? { error: reply.error } : {};
      },
    },
    jobs,
    notify: (text) => later(ctx.dialogs.show({ kind: 'ask', title: 'Кнопки', message: text, buttons: [{ id: 'ok', label: 'Закрыть' }] })),
  };
  const runner = createActionRunner(runnerDeps);

  /** Сбой внутри запуска - отказ словами, а не исключение вызывающему. */
  async function run(req: RunRequest) {
    try {
      const outcome = await runner.run(req);
      if ('started' in outcome && outcome.started === 'job') reveal();
      else if ('refuse' in outcome && outcome.job !== undefined) reveal(outcome.job);
      return outcome;
    } catch (error) {
      return { refuse: messageOf(error) };
    }
  }

  const treeRequest = (row: TreeRowRequest, label: string): RunRequest => ({
    place: 'tree',
    label,
    row: { root: row.root, rel: row.rel, kind: row.kind },
    ...(row.sessionId !== undefined && { sessionId: row.sessionId }),
    ...(row.projectId !== undefined && { projectId: row.projectId }),
    ...(row.remote !== undefined && { remote: row.remote }),
  });

  const listeners = new Set<() => void>();
  const viewOf = async (scope: TreeScope): Promise<ActionsView> => resolveActions((await deps.store.load(scope.projectId)).config, deps.mac);

  const tree: TreeActions = {
    async items(scope) {
      return (await viewOf(scope)).records
        .filter((r) => r.place === 'tree')
        .map((r): TreeActionItem => ({ label: r.label, kind: r.kind, applies: r.applies, ...(r.mask && { mask: r.mask }), ...(r.gesture && { gesture: r.gesture }), ...(r.hotkey && { hotkey: r.hotkey }) }));
    },
    async reasons(row) {
      const req = treeRequest(row, '');
      const base = await runnerDeps.ctx(req);
      const ref = req.row as NonNullable<RunRequest['row']>;
      // Строка пришла снаружи: в подстановки, git и диск она попадает после той же сверки корня, что и при запуске.
      const outside = await checkRowPath(ref, base.roots, base.session?.remote === true || row.remote === true, ports, base.session?.cwd);
      const at: ValueCtx = outside ? base : { ...base, row: ref };
      const name = treeValues(ref).name;
      const out: Record<string, string> = {};
      for (const rec of (await viewOf(row)).records) {
        if (rec.place !== 'tree' || rec.kind === 'builtin' || !applicable(rec, { kind: ref.kind, name })) continue;
        const reason = rec.kind === 'console' && row.remote === true ? REMOTE_CONSOLE : (outside ?? (await staticReason(rec, at, ports)));
        if (reason) out[rec.label] = reason;
      }
      return out;
    },
    async run(row, label): Promise<TreeActionOutcome> {
      const req = treeRequest(row, label);
      // Дерево проекта без сессии: текст агенту станет первым сообщением новой сессии, её открывает `files`.
      if (row.sessionId === undefined && findRecord(await viewOf(row), 'tree', label)?.kind === 'agent') {
        try {
          return { agent: { text: await runner.firstMessage(req), submit: true } };
        } catch (error) {
          return { refuse: messageOf(error) };
        }
      }
      const outcome = await run(req);
      if ('refuse' in outcome) return { refuse: outcome.refuse };
      return 'agent' in outcome ? outcome : { done: true };
    },
    onChange(listener) {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
  };

  return {
    jobs,
    async press(sessionId, label) {
      // Завершённая сессия консольной команде не помеха: каталог берётся последний известный (цель п.7.9).
      if ((await summary(sessionId)) === undefined) return 'нет открытой сессии';
      const outcome = await run({ place: 'bar', label, sessionId });
      return 'refuse' in outcome ? outcome.refuse : undefined;
    },
    tree,
    changed: () => {
      for (const listener of [...listeners]) listener();
    },
  };
}
