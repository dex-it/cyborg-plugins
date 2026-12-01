import type { Mr, MrDetailsResult, MrFilter, MrIntent, MrListResult } from './mrs-model.ts';
import type { TrackerKind } from './refs.ts';
import type { SourceResult } from './service.ts';

// Модель вида «MR и PR» без DOM: подписи, действия, строка под названием, слияние деталей со списком (src/renderer/mr-model.ts ai-cyborg, FR-2006, FR-2010, FR-2013).

export const MR_FILTER_OPTIONS: readonly { key: MrFilter; label: string }[] = [
  { key: 'all', label: 'Все' },
  { key: 'author', label: 'Author: я' },
  { key: 'assigned', label: 'Assignee: я' },
  { key: 'review', label: 'Reviewer: я' },
];

export const mrNumber = (kind: TrackerKind, number: number): string => `${kind === 'github' ? '#' : '!'}${number}`;

type Titled = Pick<Mr, 'kind' | 'number' | 'title' | 'state' | 'draft' | 'pipeline'>;

export function mrStatusText(mr: Pick<Mr, 'state' | 'draft'>): string {
  if (mr.state === 'merged') return 'влит';
  if (mr.state === 'closed') return 'закрыт';
  return mr.draft ? 'черновик' : 'открыт';
}

export const mrSessionLabel = (sessionId: number, mr: Titled): string =>
  `CC${sessionId} · ${mrNumber(mr.kind, mr.number)} ${mr.title} · ${mrStatusText(mr)} · ${mr.pipeline ?? '—'}`;

export const mrTooltip = (mr: Titled & Pick<Mr, 'url'>): string =>
  `${mrNumber(mr.kind, mr.number)} ${mr.title}\nСтатус: ${mrStatusText(mr)}\nПайплайн: ${mr.pipeline ?? '—'}\n${mr.url}`;

export const mrIntent = (mr: Pick<Mr, 'own'>): MrIntent => (mr.own ? 'rework' : 'review');

/** Своему MR дорабатывать нечего, пока нет замечаний; чужой всегда можно ревьюить. */
export const mrActionVisible = (mr: Pick<Mr, 'own' | 'comments'>): boolean => !mr.own || mr.comments === true;

export const mrActionLabel = (mr: Pick<Mr, 'own'>): string => (mrIntent(mr) === 'rework' ? 'Доработать' : 'Ревью');

/** Строка под названием: автор, ветки, черновик, пайплайн, апрувы; не полученное - «—», ожидаемое (pending) - «…». */
export function mrMeta(mr: Pick<Mr, 'author' | 'sourceBranch' | 'targetBranch' | 'draft' | 'pipeline' | 'approvals'>, pending = false): string {
  return [
    mr.author,
    `${mr.sourceBranch} → ${mr.targetBranch}`,
    ...(mr.draft ? ['черновик'] : []),
    pending ? 'пайплайн: …' : `пайплайн: ${mr.pipeline ?? '—'}`,
    pending ? 'апрувов: …' : (mr.approvals ?? 'апрувов: —'),
  ].join(' · ');
}

/** Показанные строки MR по ключу: детали дописываются в них, список не пересоздаётся. */
export class MrMetaSlots {
  private readonly slots = new Map<string, { textContent: string | null }>();

  clear(): void {
    this.slots.clear();
  }

  /** Запоминает строку под ключом MR и возвращает её же. */
  register<T extends { textContent: string | null }>(key: string, slot: T): T {
    this.slots.set(key, slot);
    return slot;
  }

  fill(result: { mrs: (Parameters<typeof mrMeta>[0] & { key: string })[] }): void {
    for (const mr of result.mrs) {
      const slot = this.slots.get(mr.key);
      if (slot) slot.textContent = mrMeta(mr);
    }
  }
}

/** Список с пришедшими деталями; порядок строк прежний, MR без записи - «—». d = null - детали не получены. */
export function applyMrDetails(result: MrListResult, d: MrDetailsResult | null): MrListResult {
  const byKey = new Map((d?.details ?? []).map((x) => [x.key, x]));
  return {
    ...result,
    mrs: result.mrs.map((m) => ({
      ...m,
      pipeline: byKey.get(m.key)?.pipeline ?? null,
      approvals: byKey.get(m.key)?.approvals ?? null,
      comments: byKey.get(m.key)?.comments ?? m.comments,
    })),
    tracked: d?.tracked ?? [],
    detailsId: null,
    awaiting: [],
  };
}

/**
 * Фоновое обновление не затирает известное: пайплайн, апрувы и замечания, которых новый ответ не принёс (вызов деталей упал: лимит, таймаут),
 * берутся из прежнего снимка по ключу MR; не пришли MR вне списка - остаются прежние.
 */
export function keepKnownDetails(next: MrListResult, prev: MrListResult | null): MrListResult {
  if (!prev) return next;
  const before = new Map(prev.mrs.map((m) => [m.key, m]));
  return {
    ...next,
    mrs: next.mrs.map((m) => {
      const old = before.get(m.key);
      return old ? { ...m, pipeline: m.pipeline ?? old.pipeline, approvals: m.approvals ?? old.approvals, comments: m.comments ?? old.comments } : m;
    }),
    tracked: next.tracked.length ? next.tracked : prev.tracked,
  };
}

export const findMr = (result: MrListResult, key: string): Mr | undefined => result.mrs.find((m) => m.key === key) ?? result.tracked.find((m) => m.key === key);

// ---------- сортировка, отказ выборки и пустые состояния (src/renderer/task-model.ts ai-cyborg: общие с видом задач правила, нужные виду MR) ----------

export type SortKey = 'updated' | 'created' | 'number';

export const MR_SORT_OPTIONS: readonly { key: SortKey; label: string }[] = [
  { key: 'updated', label: 'Обновлён' },
  { key: 'created', label: 'Создан' },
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

export const sourceLabel = (s: Pick<SourceResult, 'kind' | 'host' | 'path'>): string => {
  const name = s.kind === 'github' ? 'GitHub' : 'GitLab';
  return s.path ? `${name} ${s.host === 'github.com' ? '' : `${s.host}/`}${s.path}` : name;
};

/** Выборка не удалась целиком: ошибка верхнего уровня либо у каждого источника с адресом - ошибка. Запись без адреса (glab не установлен) источником не считается. */
export function fetchFailed(result: { error?: string | undefined; sources: readonly SourceResult[] }): boolean {
  if (result.error) return true;
  const real = result.sources.filter((s) => s.path);
  return real.length > 0 && real.every((s) => !!s.error);
}

export type EmptyView = 'disabled' | 'no-remotes' | 'none';

/** Чем заполнить вид, когда записей нет: null - показывать список. */
export function emptyOf(enabled: { github: boolean; gitlab: boolean }, count: number, sources: readonly SourceResult[]): EmptyView | null {
  if (!enabled.github && !enabled.gitlab) return 'disabled';
  if (count) return null;
  const real = sources.filter((s) => s.path);
  if (!real.length) return 'no-remotes';
  return real.some((s) => !s.error) ? 'none' : null;
}

export function mrEmptyView(result: MrListResult): 'disabled' | 'no-remotes' | 'no-mrs' | null {
  const view = emptyOf(result.enabled, result.mrs.length, result.sources);
  return view === 'none' ? 'no-mrs' : view;
}
