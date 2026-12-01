import {
  hasCodeHost, hasStatusSources,
  type JiraListResult, type MrDetailsResult, type MrFilterKind, type MrListResult, type Snapshot, type StatusProject,
} from './status-input.ts';

// Сбор и обновление данных «Статуса» (FR-11003, ADR-0009): один снимок на все читающие - индикатор полосы сессий, карточка, повторные открытия не ходят за данными заново.
// Перенос StatusHub.refresh из src/renderer/status.ts ai-cyborg без DOM: источники, часы и таймеры приходят на вход.

/** Как часто данные обновляются сами, пока окно на виду (D-06 фичи 11), и насколько свежими открывается карточка. */
export const REFRESH_MS = 5 * 60_000;
export const FRESH_MS = 60_000;

/** project - выбран проект; open - открыта карточка; timer - таймер либо возврат окна на экран; reload - «Обновить». */
export type RefreshTrigger = 'project' | 'open' | 'timer' | 'reload';

/** Выборки трекеров: готовые службы M-13 - M-15, по одному вызову на выборку. */
export interface StatusSources {
  listMrs(projectId: string, filter: MrFilterKind, recheck: boolean): Promise<MrListResult>;
  mrDetails(detailsId: number): Promise<MrDetailsResult | null>;
  listJira(projectId: string, recheck: boolean): Promise<JiraListResult>;
}

export interface StatusHubDeps {
  sources: StatusSources;
  /** Выбранный проект; не выбран - null. */
  project(): StatusProject | null;
  now(): number;
  /** Окно на виду: свёрнутое окно не опрашивается. */
  visible(): boolean;
  /** Периодический вызов; возвращает остановку. */
  every(ms: number, run: () => void): () => void;
  /** Снимок или признак загрузки изменились. */
  changed(): void;
}

const failedList = (message: string): MrListResult => ({ mrs: [], sources: [], tracked: [], enabled: { github: false, gitlab: false }, error: message, detailsId: null, awaiting: [] });

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Список с пришедшими деталями; порядок строк прежний, MR без записи - «—». d = null - детали не получены. */
export function withDetails(result: MrListResult, d: MrDetailsResult | null): MrListResult {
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

export class StatusHub {
  private data: Snapshot | null = null;
  private busy = false;
  private seq = 0;
  private stop: (() => void) | undefined;
  private readonly deps: StatusHubDeps;

  constructor(deps: StatusHubDeps) {
    this.deps = deps;
  }

  /** Последний снимок текущего проекта; данных нет - null. */
  snapshot(): Snapshot | null {
    return this.data;
  }

  loading(): boolean {
    return this.busy;
  }

  private stale(ms: number): boolean {
    return !this.data || this.deps.now() - this.data.at > ms;
  }

  /** Проект выбран либо его источники изменились: данные прежнего проекта сброшены, опрос перезапущен по источникам. */
  projectChanged(): void {
    this.seq++;
    this.busy = false;
    this.data = null;
    this.stop?.();
    this.stop = undefined;
    const project = this.deps.project();
    if (hasStatusSources(project)) {
      this.stop = this.deps.every(REFRESH_MS, () => {
        if (this.deps.visible()) void this.refresh('timer');
      });
      void this.refresh('project');
    }
    this.deps.changed();
  }

  /** Карточку открыли: данные старше минуты обновляются, свежие остаются (один результат на все открытия). */
  opened(): void {
    if (this.stale(FRESH_MS) && !this.busy) void this.refresh('open');
  }

  /** Окно вернулось на экран: данные старше 5 минут обновляются. */
  windowShown(): void {
    if (this.stale(REFRESH_MS)) void this.refresh('timer');
  }

  /** Список MR с деталями (пайплайн, апрувы, замечания): два вызова, как во вкладке «MR/PR». */
  private async mrs(projectId: string, filter: MrFilterKind, recheck: boolean): Promise<MrListResult> {
    let list: MrListResult;
    try {
      list = await this.deps.sources.listMrs(projectId, filter, recheck);
    } catch (error) {
      return failedList(messageOf(error));
    }
    if (list.detailsId === null) return list;
    const details = await this.deps.sources.mrDetails(list.detailsId).catch(() => null);
    return withDetails(list, details);
  }

  /**
   * trigger: project/open/timer - вход трекеров не перепроверяется; reload («Обновить») - перепроверяется (ADR-0009, п.3).
   * Идущий опрос таймер и открытие не дублируют; выбор проекта и «Обновить» его вытесняют: ответ прежнего опроса отбрасывается.
   */
  async refresh(trigger: RefreshTrigger): Promise<void> {
    const project = this.deps.project();
    if (!project || !hasStatusSources(project)) return;
    if (this.busy && (trigger === 'timer' || trigger === 'open')) return;
    const token = ++this.seq;
    const recheck = trigger === 'reload';
    this.busy = true;
    this.deps.changed();
    const { sources } = this.deps;
    const jira = project.jira?.enabled
      ? sources.listJira(project.id, recheck).catch((e: unknown): JiraListResult => ({ issues: [], truncated: false, problem: 'error', error: messageOf(e) }))
      : Promise.resolve(null);
    // Выборки MR идут по очереди: их общий пул процессов CLI не должен делиться надвое.
    const code = hasCodeHost(project);
    const mine = code ? await this.mrs(project.id, 'author', recheck) : null;
    const review = code ? await this.mrs(project.id, 'review', false) : null;
    const jiraResult = await jira;
    if (token !== this.seq) return;
    this.busy = false;
    this.data = { projectId: project.id, at: this.deps.now(), mine, review, jira: jiraResult };
    this.deps.changed();
  }

  dispose(): void {
    this.seq++;
    this.stop?.();
    this.stop = undefined;
  }
}
