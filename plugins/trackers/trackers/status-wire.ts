import type { Disposable } from '@cyborg-harness/contracts';
import { boundKeys } from './binding.ts';
import { messageOf, type TrackersEnv } from './env.ts';
import { activateStatusHub, type StatusEnv, type StatusHost, type StatusPart } from './status-activate.ts';
import type { StatusSources } from './status-hub.ts';
import type { JiraDetailsResult, JiraIssue, JiraListResult, Mr, MrDetailsResult, MrIntent, MrListResult, StatusProject } from './status-input.ts';

// Подключение «Статуса» к остальному плагину (M-13 - M-15): выборки и старт сессий идут командами своих же частей (`trackers.mrs.*`, `trackers.jira.*`), поэтому «Статус» работает на тех же службах,
// с тем же прогретым результатом входа (ADR-0009) и теми же защитами, что вкладки; своих вызовов `gh`, `glab` и `jira` у него нет. Меню выбора репозитория - диалог ядра.

type StartReply = { action: string; sessionId?: string; repos?: string[]; error?: string; reused?: boolean };

export interface JiraSessionDeps {
  readonly run: (command: string, ...args: unknown[]) => Promise<unknown>;
  /** Репозиторий выбирает человек; отмена - null. */
  readonly choose: (title: string, message: string, repos: readonly string[]) => Promise<string | null>;
}

/** «Начать» у задачи Jira (startJira src/renderer/app.ts ai-cyborg): репозиторий связанного MR, иначе единственный репозиторий проекта, иначе меню «Где начать задачу». */
export async function startJiraSession(deps: JiraSessionDeps, project: StatusProject, issue: JiraIssue, linked: Mr | undefined, button?: string): Promise<void> {
  const target = button === undefined ? issue.key : { key: issue.key, button };
  const ofMr = linked?.repos.filter((r) => project.repos.includes(r)) ?? [];
  let reply = (await deps.run('trackers.jira.start', project.id, target, ...(ofMr.length === 1 ? ofMr : []))) as StartReply;
  if (reply.repos) {
    const repo = await deps.choose('Где начать задачу', `${issue.key} ${issue.summary}`.trim(), ofMr.length > 1 ? ofMr : reply.repos);
    if (repo === null) return;
    reply = (await deps.run('trackers.jira.start', project.id, target, repo)) as StartReply;
  }
  if (reply.error) throw new Error(reply.error);
}

export function activateStatusPart(env: TrackersEnv): StatusPart {
  const { ctx, settings } = env;
  const run = (name: string, ...args: unknown[]): Promise<unknown> => ctx.commands.run(name, ...args);
  const warn = (what: string, error: unknown): void => ctx.log(`${what}: ${messageOf(error)}`, 'warn');

  const sources: StatusSources = {
    listMrs: (projectId, filter, recheck) => run('trackers.mrs.list', projectId, filter, [], recheck) as Promise<MrListResult>,
    mrDetails: (detailsId, projectId) => run('trackers.mrs.details', detailsId, projectId) as Promise<MrDetailsResult | null>,
    listJira: (projectId, recheck) => run('trackers.jira.list', projectId, recheck) as Promise<JiraListResult>,
  };

  /** Репозиторий для сессии: несколько - спрашивает человека диалогом ядра; отмена - null. */
  async function chooseRepo(title: string, message: string, repos: readonly string[]): Promise<string | null> {
    const answer = await ctx.dialogs.show({ kind: 'ask', title, message, buttons: repos.map((r) => ({ id: r, label: r })) });
    return answer !== undefined && repos.includes(answer) ? answer : null;
  }

  const refOf = (mr: Mr): { kind: Mr['kind']; host: string; path: string; number: number } => ({ kind: mr.kind, host: mr.host, path: mr.path, number: mr.number });

  const host: StatusHost = {
    sources,
    async project(): Promise<StatusProject | null> {
      const selected = await env.projects()?.selected();
      if (!selected) return null;
      const jira = await settings.jiraOf(selected.id);
      return { id: selected.id, name: selected.name, repos: selected.repos, trackers: await settings.of(selected.id), jira: { enabled: jira?.enabled === true } };
    },
    async sessionKeys(project): Promise<ReadonlySet<string>> {
      const sessions = env.sessions();
      const keys = new Set<string>();
      for (const key of await boundKeys(sessions, 'mr', project.id)) keys.add(key);
      // Задача Jira - метка вида `task` с ключом `jira:KEY` (jira-start.ts).
      for (const key of await boundKeys(sessions, 'task', project.id)) if (key.startsWith('jira:')) keys.add(key);
      return keys;
    },
    async startMr(project, mr, intent: MrIntent, button) {
      const start = { mr: refOf(mr), intent, ...(button !== undefined && { button }) };
      let reply = (await run('trackers.mrs.start', project.id, start)) as StartReply;
      if (reply.action === 'menu' && reply.repos) {
        const repo = await chooseRepo(`${mr.title}`, 'В каком репозитории открыть сессию?', reply.repos);
        if (repo === null) return;
        reply = (await run('trackers.mrs.start', project.id, start, repo)) as StartReply;
      }
      if (reply.error) throw new Error(reply.error);
      if (reply.action === 'none') throw new Error('В проекте нет репозитория этого MR.');
    },
    startJira: (project, issue, linked, button) => startJiraSession({ run, choose: chooseRepo }, project, issue, linked, button),
    jiraDetails: (projectId, key) => run('trackers.jira.details', projectId, key) as Promise<JiraDetailsResult>,
    async openMr(mr) {
      const result = (await run('trackers.mrs.open', refOf(mr))) as { error?: string };
      if (result.error) throw new Error(result.error);
    },
    openJira: (projectId, key) => run('trackers.jira.open', projectId, key) as Promise<{ error?: string }>,
  };

  let focused = true;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const statusEnv: StatusEnv = {
    reg: env.reg,
    channel: (view) => ctx.views.channel(view),
    modal: (view, init) => ctx.views.modal(view, init),
    log: (message, level) => ctx.log(message, level),
    now: () => Date.now(),
    every: (ms, fn) => {
      const timer = setInterval(fn, ms);
      timers.add(timer);
      return () => {
        clearInterval(timer);
        timers.delete(timer);
      };
    },
    focused: () => focused,
  };
  const part = activateStatusHub(statusEnv, host);

  // Свёрнутое и ушедшее в фон окно не опрашивается; возврат окна обновляет данные старше 5 минут.
  void ctx.window.focused().then((value) => void (focused = value), () => undefined);
  ctx.subscriptions.add(
    ctx.window.onFocusChange((value) => {
      focused = value;
      part.focusChanged(value);
    }),
  );
  ctx.subscriptions.add({ dispose: () => part.dispose() });

  const changed = (): void => void part.projectChanged().catch((error: unknown) => warn('проект «Статуса» не прочитан', error));
  // Выбор проекта, правка проекта и его источников.
  const sub = env.projects()?.onChange((change) => {
    if (change.type === 'selected' || change.type === 'updated' || change.type === 'removed') changed();
  });
  void sub?.catch((error: unknown) => warn('подписка «Статуса» на проекты не взялась', error));
  ctx.subscriptions.add(settings.onChange(() => changed()));

  // Сессии: вышла сессия - кнопка «К сессии» должна пропасть.
  let join: Disposable | undefined;
  const rejoin = (): void =>
    void (async () => {
      join?.dispose();
      join = undefined;
      const sessions = env.sessions();
      if (typeof sessions?.onChange === 'function') join = await sessions.onChange((event) => event.change.type === 'exit' && void part.sessionsChanged());
    })().catch((error: unknown) => warn('подписка «Статуса» на сессии не взялась', error));
  ctx.contracts.onChange('cyborg.sessions', rejoin);
  rejoin();
  ctx.subscriptions.add({ dispose: () => join?.dispose() });

  void part.projectChanged().catch((error: unknown) => warn('проект «Статуса» не прочитан', error));
  return part;
}
