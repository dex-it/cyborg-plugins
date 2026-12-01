import type { SourceResult } from './service.ts';
import type { TaskDetailsResult } from './tasks-details.ts';
import type { Task, TasksResult } from './tasks-list.ts';

// Модель панели задач без DOM (src/renderer/task-model.ts, из task-flow.ts - выборка и обновление, row-marks.ts ai-cyborg): сортировка, метки, пустые состояния, описания, одиночный полёт обновления,
// возраст снимка. Вид (`ui/tasks.ts`) только рисует; правила проверяются тестами без окна. Привязка сессий и «Начать» - `binding.ts` (`decideStart`, `StartGuard`).

export type SortKey = 'updated' | 'created' | 'number';

export const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: 'updated', label: 'Обновлена' },
  { key: 'created', label: 'Создана' },
  { key: 'number', label: 'Номер' },
];

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

/** Новые сверху; при равенстве порядок по ключу, чтобы список не прыгал между обновлениями. */
export function sortByKey<T extends { number: number; key: string; createdAt: string; updatedAt: string }>(items: T[], by: SortKey): T[] {
  const value = (t: T): number => (by === 'number' ? t.number : time(by === 'created' ? t.createdAt : t.updatedAt));
  return [...items].sort((a, b) => value(b) - value(a) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export const sortTasks = (tasks: Task[], by: SortKey): Task[] => sortByKey(tasks, by);

type Titled = Pick<Task, 'number' | 'title' | 'state' | 'workflow'>;

export function statusText(task: Pick<Task, 'state' | 'workflow'>): string {
  return [task.state === 'open' ? 'открыта' : 'закрыта', ...task.workflow].join(', ');
}

export const sessionLabel = (sessionId: number, task: Titled): string => `CC${sessionId} · #${task.number} ${task.title} · ${statusText(task)}`;

export const taskTooltip = (task: Titled & Pick<Task, 'url'>): string => `#${task.number} ${task.title}\nСтатус: ${statusText(task)}\n${task.url}`;

export const findTask = (result: TasksResult, key: string): Task | undefined =>
  result.tasks.find((t) => t.key === key) ?? result.tracked.find((t) => t.key === key);

export const sourceLabel = (s: Pick<SourceResult, 'kind' | 'host' | 'path'>): string => {
  const name = s.kind === 'github' ? 'GitHub' : 'GitLab';
  return s.path ? `${name} ${s.host === 'github.com' ? '' : `${s.host}/`}${s.path}` : name;
};

/**
 * Выборка не удалась целиком: ошибка верхнего уровня (отказ команды, проект не найден) либо каждый источник с адресом ответил ошибкой
 * (нет сети, выход из gh, лимит). Частичный отказ не провал: ответ заменяет снимок, ошибка упавшего источника видна в списке.
 */
export function fetchFailed(result: { error?: string; sources: readonly SourceResult[] }): boolean {
  if (result.error) return true;
  const real = result.sources.filter((s) => s.path);
  return real.length > 0 && real.every((s) => !!s.error);
}

export type EmptyView = 'disabled' | 'no-remotes' | 'none';

/** Чем заполнить панель, когда записей нет: null - показывать список. */
export function emptyOf(enabled: { github: boolean; gitlab: boolean }, count: number, sources: readonly SourceResult[], none: 'none'): EmptyView | null {
  if (!enabled.github && !enabled.gitlab) return 'disabled';
  if (count) return null;
  const real = sources.filter((s) => s.path);
  if (!real.length) return 'no-remotes';
  return real.some((s) => !s.error) ? none : null;
}

/** Чем заполнить панель, когда задач нет: null - показывать список. */
export function emptyView(result: TasksResult): 'disabled' | 'no-remotes' | 'no-tasks' | null {
  const view = emptyOf(result.enabled, result.tasks.length, result.sources, 'none');
  return view === 'none' ? 'no-tasks' : view;
}

// ---------- метки ----------

export type LabelMode = '+' | '-';
/** Имя метки (точное, общее для источников) -> обязательная либо исключённая. */
export type LabelFilter = ReadonlyMap<string, LabelMode>;

export function matchLabels(task: Pick<Task, 'labels'>, filter: LabelFilter): boolean {
  if (!filter.size) return true;
  const names = new Set(task.labels.map((l) => l.name));
  for (const [name, mode] of filter) if (names.has(name) !== (mode === '+')) return false;
  return true;
}

export const filterByLabels = <T extends Pick<Task, 'labels'>>(tasks: T[], filter: LabelFilter): T[] =>
  filter.size ? tasks.filter((t) => matchLabels(t, filter)) : tasks;

/** Фильтр дал пустой список из непустой выборки. */
export const labelEmpty = (tasks: Pick<Task, 'labels'>[], filter: LabelFilter): boolean =>
  filter.size > 0 && tasks.length > 0 && filterByLabels(tasks, filter).length === 0;

export const requireLabel = (filter: LabelFilter, name: string): LabelFilter => new Map(filter).set(name, '+');

/** Нет -> обязательная -> исключённая -> снята. */
export function cycleLabel(filter: LabelFilter, name: string): LabelFilter {
  const next = new Map(filter);
  const mode = filter.get(name);
  if (mode === undefined) next.set(name, '+');
  else if (mode === '+') next.set(name, '-');
  else next.delete(name);
  return next;
}

export const serializeLabelFilter = (filter: LabelFilter): string => JSON.stringify([...filter]);

/** Повреждённое значение целиком даёт пустой фильтр. */
export function parseLabelFilter(raw: string | null | undefined): LabelFilter {
  if (raw === null || raw === undefined) return new Map();
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return new Map();
    const out = new Map<string, LabelMode>();
    for (const pair of data) {
      if (!Array.isArray(pair) || pair.length !== 2) return new Map();
      const [name, mode] = pair as [unknown, unknown];
      if (typeof name !== 'string' || !name || (mode !== '+' && mode !== '-')) return new Map();
      out.set(name, mode);
    }
    return out;
  } catch {
    return new Map();
  }
}

/** Метки выборки и сохранённого фильтра: имя -> цвет первой метки с цветом; по алфавиту. */
export function availableLabels(tasks: Pick<Task, 'labels'>[], filter: LabelFilter): Map<string, string | null> {
  const colors = new Map<string, string | null>();
  for (const task of tasks) {
    for (const { name, color } of task.labels) {
      if (!colors.has(name) || (colors.get(name) === null && color)) colors.set(name, color);
    }
  }
  for (const name of filter.keys()) if (!colors.has(name)) colors.set(name, null);
  return new Map([...colors].sort(([a], [b]) => a.localeCompare(b)));
}

const channel = (v: number): number => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** Цвет текста на фоне '#rrggbb' с большим контрастом по WCAG; неверный фон - null. */
export function labelInk(color: string | null): '#000000' | '#ffffff' | null {
  const m = color ? /^#([0-9a-f]{6})$/.exec(color) : null;
  if (!m) return null;
  const n = parseInt(m[1] ?? '', 16);
  const l = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  return 1.05 / (l + 0.05) > (l + 0.05) / 0.05 ? '#ffffff' : '#000000';
}

// ---------- детали ----------

const dateText = (iso: string): string => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '—' : new Date(t).toLocaleString('ru');
};

export const detailsLines = (task: Pick<Task, 'author' | 'assignees' | 'createdAt' | 'updatedAt'>): string[] => [
  `Автор: ${task.author || '—'}`,
  `Исполнители: ${task.assignees.length ? task.assignees.join(', ') : 'не назначены'}`,
  `Создана: ${dateText(task.createdAt)}`,
  `Обновлена: ${dateText(task.updatedAt)}`,
];

export const descriptionText = (text: string | null | undefined): string => (text && text.trim() ? text : 'Описания нет');

export type DescriptionState = { state: 'loading' } | { state: 'done'; text: string } | { state: 'error'; message: string };

/** Описания раскрытых задач: готовое держится до сброса, отказ в кэш не попадает, поздний ответ прежнего поколения отбрасывается. */
export class DescriptionStore {
  private readonly entries = new Map<string, DescriptionState>();
  private generation = 0;

  get(key: string): DescriptionState | undefined {
    return this.entries.get(key);
  }

  /** Поколение для запроса либо null, если запрос не нужен (идёт, готов или отказ ещё показан). */
  begin(key: string): number | null {
    const cur = this.entries.get(key);
    if (cur) return null;
    this.entries.set(key, { state: 'loading' });
    return this.generation;
  }

  finish(key: string, generation: number, result: TaskDetailsResult): boolean {
    if (generation !== this.generation) return false;
    this.entries.set(key, 'error' in result ? { state: 'error', message: result.error } : { state: 'done', text: result.description });
    return true;
  }

  /** Отказ показывается до следующего раскрытия. */
  forgetError(key: string): void {
    if (this.entries.get(key)?.state === 'error') this.entries.delete(key);
  }

  reset(): void {
    this.entries.clear();
    this.generation++;
  }
}

// ---------- выборка и обновление ----------

/** Что запустило выборку; кэш входа в трекерах сбрасывает только «Обновить» (FR-1006). */
export type RefreshTrigger = 'open' | 'tab' | 'filter' | 'project' | 'reload' | 'timer';

export const recheckFor = (trigger: RefreshTrigger): boolean => trigger === 'reload';

/** Возраст снимка, после которого фон и открытие вида выбирают заново. */
export const SNAPSHOT_TTL_MS = 5 * 60_000;
/** Шаг фоновой проверки устаревания: снимок обновится не позже TTL плюс шаг. */
export const SNAPSHOT_TICK_MS = 30_000;
export const RELOAD_DEBOUNCE_MS = 300;

/**
 * Фоновая выборка не удалась (`fetchFailed`), а годный снимок есть: он остаётся на экране (сеть моргнула - список не пропадает),
 * повтор - не раньше TTL от неудачи. Открытие, вкладка, фильтр и «Обновить» показывают ошибку: человек ждал ответа.
 */
export const keepSnapshotOnError = (trigger: RefreshTrigger, hasSnapshot: boolean, failed: boolean): boolean =>
  trigger === 'timer' && hasSnapshot && failed;

/** Ответы равны по содержимому: номер выборки и служебные поля деталей у каждого ответа свои и в счёт не идут. */
export const sameSnapshot = (a: unknown, b: unknown): boolean => {
  const plain = (value: unknown): string => JSON.stringify(value, (key, item: unknown) => (key === 'selection' || key === 'detailsId' || key === 'awaiting' ? undefined : item));
  return plain(a) === plain(b);
};

/** null - снимка нет. */
export const snapshotStale = (at: number | null, now: number, ttl = SNAPSHOT_TTL_MS): boolean => at === null || now - at >= ttl;

export interface Listenable {
  addEventListener(type: string, listener: () => void): void;
}

type Refresh = (force: boolean, trigger: RefreshTrigger) => Promise<void>;

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const windowTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Серия вызовов за ms сливается в один - последний. */
export function debounce(fn: () => void, ms: number, timers: Timers = windowTimers): () => void {
  let handle: unknown = null;
  return () => {
    if (handle !== null) timers.clear(handle);
    handle = timers.set(() => {
      handle = null;
      fn();
    }, ms);
  };
}

/**
 * Проводка шапки вида: смена фильтра - новый вопрос, вытесняет фоновую выборку;
 * «Обновить» - внеочередной цикл того же фонового обновления, серия кликов сливается дебаунсом.
 */
export function wireRefresh(controls: { filter: Listenable; reload: Listenable }, refresh: Refresh, timers: Timers = windowTimers): void {
  controls.filter.addEventListener('change', () => void refresh(true, 'filter'));
  controls.reload.addEventListener('click', debounce(() => void refresh(true, 'reload'), RELOAD_DEBOUNCE_MS, timers));
}

export type PanelEvent = 'open' | 'tab' | 'project';

/** Выборка по событию панели: смена проекта - всегда и в обход флага загрузки; открытие и вкладка - только при устаревшем снимке. */
export function refreshOnPanelEvent(refresh: Refresh, event: PanelEvent, loadedAt: number | null = null, now = Date.now()): Promise<void> {
  if (event === 'project') return refresh(true, event);
  return snapshotStale(loadedAt, now) ? refresh(false, event) : Promise.resolve();
}

/** Одиночный полёт обновления и токен ответа: без force второй запрос не начинается, ответ не текущего токена отбрасывается. */
export class RefreshGate {
  private token = 0;
  private busy = false;

  get loading(): boolean {
    return this.busy;
  }

  /** Токен нового запроса либо null, если идёт загрузка и force не задан. */
  begin(force: boolean): number | null {
    if (this.busy && !force) return null;
    this.busy = true;
    return ++this.token;
  }

  /** Сбрасывает запрос в полёте: его ответ будет отброшен. */
  cancel(): void {
    this.token++;
    this.busy = false;
  }

  /** true - выборка токена остаётся текущей: ни новой выборки, ни смены проекта после неё. */
  isCurrent(token: number): boolean {
    return token === this.token;
  }

  /** true - ответ актуален и загрузка закончена; false - ответ устарел. */
  finish(token: number): boolean {
    if (token !== this.token) return false;
    this.busy = false;
    return true;
  }
}

// ---------- метка строки, с которой ушли в сессию ----------

interface MarkableRow {
  classList: { toggle(name: string, on?: boolean): unknown };
  scrollIntoView?(options?: unknown): void;
}

/**
 * Строка списка, с которой человек ушёл в сессию: при возвращении на панель она подсвечена и видна.
 * Строки регистрируются при каждой перерисовке, метка переживает её.
 */
export class RowMarks<R extends MarkableRow = HTMLElement> {
  private readonly rows = new Map<string, R>();
  private key: string | null = null;

  /** Перед перерисовкой списка: прежние строки уйдут из DOM. */
  clear(): void {
    this.rows.clear();
  }

  register(key: string, row: R): R {
    this.rows.set(key, row);
    row.classList.toggle('returned', key === this.key);
    return row;
  }

  /** null снимает метку. */
  set(key: string | null): void {
    this.key = key;
    for (const [rowKey, row] of this.rows) row.classList.toggle('returned', rowKey === key);
  }

  /** Строка есть в показанном списке; под фильтром её может не быть. */
  reveal(key: string): boolean {
    this.set(key);
    const row = this.rows.get(key);
    if (!row) return false;
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
    return true;
  }
}
