import { buttonOf } from './prompts.ts';
import { buildCard, indicatorOf, issueDetailView, type Card, type IssueDetailView, type Indicator } from './status-card.ts';
import { StatusHub, type StatusSources } from './status-hub.ts';
import type { JiraDetailsResult, JiraIssue, Mr, MrIntent, Snapshot, StatusProject } from './status-input.ts';
import { mrsOfIssue } from './status-model.ts';

// Главная часть «Статуса» (FR-11002, FR-11003, FR-11009, FR-11010): держит один снимок данных проекта, отдаёт его видам и принимает от них команды.
// Вид `status` (toolbar, вклад в полосу сессий) рисует индикатор, вид `status-card` (modal, Escape принадлежит виду) - карточку. Виды сами ничего не запрашивают и ключей не придумывают:
// каждая команда проверяет ключ по последнему снимку (FR-11010: «детали, адрес и старт принимают ключ только из последнего списка»), сессию открывает только нажатие человека.

export const STATUS_COMMANDS = {
  /** Индикатор и карточка по последнему снимку. */
  card: 'trackers.status.card',
  /** Открыть карточку (окно `status-card`). */
  open: 'trackers.status.open',
  /** Вид-кнопка сообщает, на виду ли окно: от этого идёт таймер обновления. */
  window: 'trackers.status.window',
  /** «Обновить»: вход трекеров перепроверяется. */
  reload: 'trackers.status.reload',
  /** Детали раскрытой задачи Jira. */
  details: 'trackers.status.details',
  /** Задача раскрыта либо свёрнута: помнится, пока карточка закрыта. */
  expand: 'trackers.status.expand',
  /** Начать сессию по MR (`review`, `rework`, `ci`) либо задаче Jira. */
  start: 'trackers.status.start',
  /** Открыть MR или задачу Jira в браузере. */
  browse: 'trackers.status.browse',
} as const;

export const STATUS_VIEW = 'status';
export const STATUS_CARD_VIEW = 'status-card';

/** Сообщения главной части видам (канал по имени вида). */
export type ToStatusView = { type: 'indicator'; indicator: Indicator };
/** Без `card` - карточка изменилась, но в сообщение не помещается: вид берёт её командой. */
export type ToCardView = { type: 'card'; card?: Card };

/** Что вид получает по команде карточки. */
export interface CardState {
  indicator: Indicator;
  card: Card;
}

export type DetailsAnswer = { view: IssueDetailView } | { error: string };

/** Что нужно «Статусу» от остального плагина: выборки, сессии, браузер. Подключается в index.ts к службам M-13 - M-15; сам «Статус» их не вызывает мимо этого описания. */
export interface StatusHost {
  /** Источники данных: те же выборки, что у вкладок «Задачи» и «MR/PR» (один результат входа, ADR-0009). */
  sources: StatusSources;
  /** Выбранный проект со своими источниками; не выбран - null. */
  project(): Promise<StatusProject | null>;
  /** Ключи записей проекта, по которым открыта сессия: ключ MR либо `jira:KEY` (метки сессий у `sessions`). */
  sessionKeys(project: StatusProject): Promise<ReadonlySet<string>>;
  /** Сессия по MR: намерение `review`, `rework` либо `ci`; повторное действие ведёт к уже открытой. */
  startMr(project: StatusProject, mr: Mr, intent: MrIntent, button?: string): Promise<void>;
  /** Сессия по задаче Jira; репозиторий - связанного MR, иначе единственный либо выбранный человеком. */
  startJira(project: StatusProject, issue: JiraIssue, linked: Mr | undefined, button?: string): Promise<void>;
  jiraDetails(projectId: string, key: string): Promise<JiraDetailsResult>;
  /** Только `http` и `https`: проверку адреса делает служба. */
  openMr(mr: Mr): Promise<void>;
  openJira(projectId: string, key: string): Promise<{ error?: string }>;
}

/** Среда главной части: `ctx` плагина или подставная. */
export interface StatusEnv {
  reg(name: string, handler: (...args: unknown[]) => unknown): void;
  channel(view: string): { post(message: unknown): Promise<void> };
  modal(view: string, init: { title: string; data: unknown; size: { width: number; height: number }; escape: 'view' }): Promise<unknown>;
  log(message: string, level?: 'warn'): void;
  now(): number;
  every(ms: number, run: () => void): () => void;
}

const MR_INTENTS: readonly string[] = ['review', 'rework', 'ci'];
const JIRA_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Помещаются ли данные в сообщение виду и в данные окна: у ядра 64 КиБ по `v8.serialize` (кириллица - два байта на знак). Ответ команды этого предела не имеет. */
const fitsView = (data: unknown): boolean => JSON.stringify(data).length * 2 < 60 * 1024;

export interface StatusPart {
  hub: StatusHub;
  /** Выбранный проект или его источники изменились. */
  projectChanged(): Promise<void>;
  /** Открылась или закрылась сессия: кнопки «К сессии» перечитываются. */
  sessionsChanged(): Promise<void>;
  state(): CardState;
  dispose(): void;
}

export function activateStatusHub(env: StatusEnv, host: StatusHost): StatusPart {
  let current: StatusProject | null = null;
  let cardOpen = false;
  /** Данные собираются, только когда у «Статуса» есть читатель: вид-кнопка спросил состояние либо открыта карточка. Без вида выборок и таймера нет. */
  let active = false;
  let lastIndicator = '';
  /** Окно на виду (не свёрнуто и не скрыто): пока вид не сказал иного - на виду. Без фокуса, но на экране, окно опрашивается. */
  let visible = true;
  let keys: ReadonlySet<string> = new Set();
  const starting = new Set<string>();
  /** Раскрытые задачи выбранного проекта (HA-1109). */
  const expanded = new Set<string>();

  const hub = new StatusHub({
    sources: host.sources,
    project: () => current,
    now: env.now,
    visible: () => visible,
    every: env.every,
    changed: () => {
      push();
      void syncKeys().then((moved) => moved && push());
    },
  });

  // Снимок прежнего проекта виду не показывается: после смены проекта до первого ответа данных нет.
  const snapshot = (): Snapshot | null => {
    const data = hub.snapshot();
    return data && data.projectId === current?.id ? data : null;
  };
  const state = (): CardState => {
    const data = snapshot();
    return {
      indicator: indicatorOf(current, data),
      card: buildCard({ project: current, data, loading: hub.loading(), now: env.now(), hasSession: (key) => keys.has(key), expanded }),
    };
  };
  const post = (view: string, message: ToStatusView | ToCardView): void => void env.channel(view).post(message).catch((error: unknown) => env.log(`вид ${view} не принял сообщение: ${messageOf(error)}`, 'warn'));
  function push(): void {
    const { indicator, card } = state();
    const key = JSON.stringify(indicator);
    if (key !== lastIndicator) {
      lastIndicator = key;
      post(STATUS_VIEW, { type: 'indicator', indicator });
    }
    if (cardOpen) post(STATUS_CARD_VIEW, fitsView(card) ? { type: 'card', card } : { type: 'card' });
  }

  /** Какие записи уже ведут к сессии; true - набор изменился. Служба сессий недоступна - прежний набор. */
  async function syncKeys(): Promise<boolean> {
    if (!current) return false;
    const project = current;
    const next = await host.sessionKeys(project).catch((error: unknown) => {
      env.log(`сессии записей «Статуса» не прочитаны: ${messageOf(error)}`, 'warn');
      return keys;
    });
    if (current !== project) return false;
    const moved = next.size !== keys.size || [...next].some((k) => !keys.has(k));
    keys = next;
    return moved;
  }

  async function projectChanged(): Promise<void> {
    const before = current?.id;
    try {
      current = await host.project();
    } catch (error) {
      env.log(`проект для «Статуса» не прочитан: ${messageOf(error)}`, 'warn');
      current = null;
    }
    if (current?.id !== before) expanded.clear();
    if (active) hub.projectChanged();
  }

  /** Первый читатель включает сбор: с него начинается опрос текущего проекта. */
  function wake(): void {
    if (active) return;
    active = true;
    hub.projectChanged();
  }

  const open = async (): Promise<void> => {
    if (cardOpen || !current) return;
    wake();
    cardOpen = true;
    hub.opened();
    await syncKeys();
    const { card } = state();
    // Окно не ждём: команда вида вернулась бы только после закрытия. Закрыто - перерисовка карточке больше не нужна.
    void env
      .modal(STATUS_CARD_VIEW, { title: card.project, data: fitsView(card) ? card : { ...card, summary: '', notes: [], sections: [], pending: true }, size: { width: 640, height: 560 }, escape: 'view' })
      .catch((error: unknown) => env.log(`карточка «Статус» не открылась: ${messageOf(error)}`, 'warn'))
      .finally(() => void (cardOpen = false));
  };

  /** MR из последнего снимка по ключу; чужого ключа нет. */
  const mrByKey = (key: unknown): Mr | undefined => {
    const data = snapshot();
    if (typeof key !== 'string' || !data) return undefined;
    return [...(data.mine?.mrs ?? []), ...(data.review?.mrs ?? [])].find((mr) => mr.key === key);
  };
  const issueByKey = (key: unknown): JiraIssue | undefined => {
    if (typeof key !== 'string' || !JIRA_KEY.test(key)) return undefined;
    return snapshot()?.jira?.issues.find((issue) => issue.key === key);
  };

  env.reg(STATUS_COMMANDS.card, async () => {
    wake();
    await syncKeys();
    return state();
  });
  env.reg(STATUS_COMMANDS.open, open);
  env.reg(STATUS_COMMANDS.window, (value) => {
    const shown = value === true && !visible;
    visible = value === true;
    if (shown && active) hub.windowShown();
  });
  env.reg(STATUS_COMMANDS.reload, async () => {
    wake();
    await hub.refresh('reload');
  });
  env.reg(STATUS_COMMANDS.details, async (key): Promise<DetailsAnswer> => {
    const issue = issueByKey(key);
    if (!issue || !current) return { error: 'Задачи нет в последнем списке: обновите карточку.' };
    const result = await host.jiraDetails(current.id, issue.key).catch((error: unknown): JiraDetailsResult => ({ problem: 'error', error: messageOf(error) }));
    return 'details' in result ? { view: issueDetailView(result.details, env.now()) } : { error: result.error };
  });
  env.reg(STATUS_COMMANDS.expand, (key, open) => {
    if (open !== true) return void expanded.delete(String(key));
    const issue = issueByKey(key);
    if (issue) expanded.add(issue.key);
  });
  // Второй аргумент - ключ записи или `{ key, button }` у своей кнопки запуска; намерение своей кнопки MR выбирает главная часть.
  env.reg(STATUS_COMMANDS.start, async (kind, target, intent): Promise<void> => {
    const button = buttonOf(target);
    const key = button === undefined ? target : (target as { key?: unknown }).key;
    const project = current;
    if (!project) throw new Error('Проект не выбран.');
    const id = `${String(kind)}:${String(key)}`;
    if (starting.has(id)) return; // двойной нажим не открывает вторую сессию
    starting.add(id);
    try {
      if (kind === 'mr') {
        const mr = mrByKey(key);
        if (!mr) throw new Error('MR нет в последнем списке: обновите карточку.');
        if (button !== undefined) await host.startMr(project, mr, mr.own ? 'rework' : 'review', button);
        else if (typeof intent !== 'string' || !MR_INTENTS.includes(intent)) throw new Error('Неизвестное намерение.');
        else await host.startMr(project, mr, intent as MrIntent);
      } else if (kind === 'jira') {
        const issue = issueByKey(key);
        if (!issue) throw new Error('Задачи нет в последнем списке: обновите карточку.');
        const data = snapshot();
        const linked = mrsOfIssue(issue, [...(data?.mine?.mrs ?? []), ...(data?.review?.mrs ?? [])])[0];
        await host.startJira(project, issue, linked, ...(button === undefined ? [] : [button]));
      } else throw new Error('Неизвестный род записи.');
      if (await syncKeys()) push();
    } finally {
      starting.delete(id);
    }
  });
  env.reg(STATUS_COMMANDS.browse, async (kind, key): Promise<{ error?: string }> => {
    if (kind === 'mr') {
      const mr = mrByKey(key);
      if (!mr) return { error: 'MR нет в последнем списке: обновите карточку.' };
      await host.openMr(mr);
      return {};
    }
    const issue = issueByKey(key);
    if (kind !== 'jira' || !issue || !current) return { error: 'Задачи нет в последнем списке: обновите карточку.' };
    return host.openJira(current.id, issue.key);
  });

  return {
    hub,
    projectChanged,
    async sessionsChanged() {
      if (await syncKeys()) push();
    },
    state,
    dispose() {
      hub.dispose();
    },
  };
}
