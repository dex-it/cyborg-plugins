import type { SessionBinding, SessionLabels } from '@cyborg-plugins/contracts';

// Общее для главной части и вида: что вид знает о вкладке и как из меток собирается заголовок. Только данные и чистые функции.
// Заголовок собирается в памяти и в документ вкладки не пишется: привязка задачи и MR на диск не попадает (FR-1015, FR-2014).

/** Состояние сессии для вкладки: ждёт запуска агента, работает, ждёт человека, вышла. */
export type TabState = 'starting' | 'working' | 'waiting' | 'exited';

/** О чём сессия: название разговора из журнала агента, первый запрос (обычно постановка задачи) и последний. Только в памяти (cyborg.agent 1.2). */
export interface SessionContext {
  title?: string;
  first?: string;
  last?: string;
}

/** Строки подсказки вкладки о разговоре (src/renderer/session-context.ts ai-cyborg): совпавший с задачей последний запрос не повторяется. */
export function contextTooltip({ title, first, last }: SessionContext): string {
  return [title, first && `Задача: ${first}`, last && last !== first && `Последний запрос: ${last}`].filter(Boolean).join('\n');
}

/** Вкладка глазами вида (`sessions.tabs`). Ключ вкладки - документ: он переживает восстановление сессии, а id сессии при этом меняется. */
export interface TabInfo {
  readonly doc: string;
  /** Нет у вкладки прошлого запуска, которую ещё не поднимали. */
  readonly sessionId: string | null;
  /** Заголовок для человека: «Claude Code 1 · #12 Название · открыта». */
  readonly title: string;
  readonly agent: string;
  /** Текущий каталог сессии (после перехода в worktree - он); нет вестей - каталог запуска. */
  readonly cwd: string | null;
  readonly state: TabState;
  /** Почему ждёт человека: текст агента без содержимого запроса. */
  readonly reason?: string;
  /** Привязка к задаче и MR: для подсказки и кнопки возврата к списку. */
  readonly labels: SessionLabels;
  /** Название разговора и запросы человека; нет вестей - поля нет. */
  readonly context?: SessionContext;
  /** Кто открыл сессию: заголовок вкладки родителя, а после его закрытия или выхода - «CC<n> (закрыта)». */
  readonly openedBy?: string;
  /** Прошлый запуск приложения, процесса нет: вкладку поднимает `sessions.restore`. */
  readonly previous: boolean;
  /** Проект вкладки: полоса показывает только вкладки выбранного (FR-10011). Нет - вкладка из документа прежней версии, видна всегда. */
  readonly project?: string;
  /** Документ вкладки открывшей сессии: новая дочерняя встаёт справа от неё. */
  readonly parent?: string;
  /** Вкладка привязана к задаче или MR, и список есть кому показать (trackers). */
  readonly returnable?: boolean;
  /** Окружение идущей сессии устарело (FR-21016). */
  readonly env?: EnvMark;
}

/** Переменные, изменившиеся с запуска сессии; `restart: false` - вкладку ведёт вызвавшая сессия. */
export interface EnvMark {
  readonly names: readonly string[];
  readonly restart: boolean;
}

export function staleTitle({ names, restart }: EnvMark): string {
  const tail = restart ? 'Перезапуск продолжит разговор с новым окружением.' : 'Перезапуск недоступен: сессию ведёт вызвавшая.';
  return `Окружение сессии устарело: ${names.join(', ')}. ${tail}`;
}

const part = (binding: SessionBinding | undefined): string | undefined => (binding === undefined ? undefined : [binding.title, binding.status].filter((s) => s !== undefined && s !== '').join(' · '));

const basename = (path: string): string => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path;
export const inside = (dir: string, root: string): boolean => dir === root || dir.startsWith(`${root}/`) || dir.startsWith(`${root}\\`);

/**
 * Подпись своего корня (src/renderer/roots.ts ai-cyborg): репозиторий или «репозиторий ⎇ worktree». `repo` - репозиторий запуска, `root` - корень git текущего
 * каталога. Сессия уходит и в worktree репозитория из `--add-dir`; worktree вне проекта считается стартового репозитория.
 */
export function rootLabel(repo: string, root: string, repos: readonly string[]): string {
  const owners = repos.filter((r) => inside(root, r));
  const owner = owners.length > 0 ? owners.reduce((a, b) => (b.length > a.length ? b : a)) : repo;
  return root === owner ? basename(root) : `${basename(owner)} ⎇ ${basename(root)}`;
}

/**
 * Заголовок вкладки по меткам: «CC1 · #12 Название · открыта» (FR-1014) и то же для MR (FR-2013). Название и статус привязки даёт трекер, как их записать
 * (номер, `!` у MR GitLab, метки `workflow::…` через запятую), решает он. Привязок нет - вместо них подпись своего корня (FR-4005).
 */
export function composeTitle(base: string, labels: SessionLabels, root?: string): string {
  const filled = (s: string | undefined): s is string => s !== undefined && s !== '';
  const bound = [part(labels.task), part(labels.mr)].filter(filled);
  return [base, ...(bound.length > 0 ? bound : [root])].filter(filled).join(' · ');
}

/** Подсказка вкладки: заголовок, о чём разговор, кто открыл, устаревшее окружение, каталог и ссылки привязок. */
export function tabTooltip(tab: Pick<TabInfo, 'title' | 'cwd' | 'labels' | 'context' | 'openedBy' | 'env'>): string {
  const lines = [tab.title, contextTooltip(tab.context ?? {}), tab.openedBy && `Открыта сессией ${tab.openedBy}`, tab.env && staleTitle(tab.env), tab.cwd, tab.labels.task?.url, tab.labels.mr?.url];
  return lines.filter((s) => s !== undefined && s !== null && s !== '').join('\n');
}

/** Куда ведёт кнопка возврата из сессии, начатой по задаче или MR (src/renderer/panel-return.ts); у обычной сессии её нет. */
export interface ReturnTarget {
  readonly tab: 'tasks' | 'mrs';
  readonly key: string;
  readonly label: string;
  readonly title: string;
}

/** Короткая ссылка на объект трекера для подписи кнопки: первое слово названия привязки («#12», «!7», «PROJ-5»). */
const refOf = (binding: SessionBinding): string => binding.title.trim().split(/\s+/)[0] || binding.key;

export function returnTarget(labels: SessionLabels): ReturnTarget | null {
  if (labels.mr) {
    const ref = refOf(labels.mr);
    return { tab: 'mrs', key: labels.mr.key, label: `К ${ref} в списке`, title: `Открыть список MR/PR на ${ref}` };
  }
  // Задачи Jira в списке «Задачи» нет (ключ `jira:KEY`, trackers/jira-start.ts): возвращаться некуда.
  if (labels.task && !labels.task.key.startsWith('jira:')) {
    const ref = refOf(labels.task);
    return { tab: 'tasks', key: labels.task.key, label: `К ${ref} в списке`, title: `Открыть список задач на ${ref}` };
  }
  return null;
}
