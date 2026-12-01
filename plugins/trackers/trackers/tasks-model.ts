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
export function sortByKey<T extends { number: number; key: string; createdAt: string; updatedAt: string }>(items: readonly T[], by: SortKey): T[] {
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

// Правила обновления общие для задач и MR: их держит `flow.ts` (триггеры, TTL снимка, `RefreshGate`, дебаунс «Обновить»); здесь они переданы виду задач как есть.
export {
  debounce,
  keepSnapshotOnError,
  recheckFor,
  refreshOnPanelEvent,
  RefreshGate,
  RELOAD_DEBOUNCE_MS,
  sameSnapshot,
  snapshotStale,
  SNAPSHOT_TICK_MS,
  SNAPSHOT_TTL_MS,
  wireRefresh,
  type Listenable,
  type PanelEvent,
  type RefreshTrigger,
  type Timers,
} from './flow.ts';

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
