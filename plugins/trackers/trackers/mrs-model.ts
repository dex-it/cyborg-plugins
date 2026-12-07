import { buttonOf } from './prompts.ts';
import { DEFAULT_PROMPTS, fillPrompt, type PromptId } from './prompts.ts';
import type { SourceResult } from './service.ts';
import { MAX_TRACKED } from './tasks-list.ts';
import { validateRef, type TaskRef, type TrackerKind, type TrackerSettings } from './refs.ts';

// Модель MR и PR: ссылка, строка списка, разбор ответов gh и glab, фильтры, сводки пайплайна и апрувов, проверка аргументов каналов и первое сообщение сессии.
// Перенесено из src/main/mrs.ts ai-cyborg без изменения правил (FR-2001 - FR-2016, NFR-2001).

export type MrRef = TaskRef;
export type MrFilter = 'all' | 'author' | 'assigned' | 'review';
/** review - чужой MR; rework - замечания к своему; ci - упавший пайплайн своего MR (FR-11009). */
export type MrIntent = 'review' | 'rework' | 'ci';
export type MrState = 'open' | 'merged' | 'closed';

export interface Mr extends MrRef {
  key: string;
  title: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  draft: boolean;
  state: MrState;
  /** null - не получен. */
  pipeline: string | null;
  approvals: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  /** Автор - пользователь хоста: действие «Доработать» вместо «Ревью». */
  own: boolean;
  /** В MR есть открытые замечания: без них «Доработать» не показывается. undefined/null - не известно. */
  comments?: boolean | null | undefined;
  /** Репозитории проекта, чей remote указывает на трекер MR. */
  repos: string[];
}

export interface MrListResult {
  mrs: Mr[];
  sources: SourceResult[];
  tracked: Mr[];
  enabled: TrackerSettings;
  error?: string;
  /** Номер выборки для mrs:details; null - деталей не будет. */
  detailsId: number | null;
  /** Ключи MR, чьи пайплайн и апрувы придут с деталями. */
  awaiting: string[];
}

export interface MrDetail {
  key: string;
  /** null - не получен. */
  pipeline: string | null;
  approvals: string | null;
  /** Признак замечаний приходит с деталями: GitLab - по нерешённым тредам своих MR, GitHub - по отзывам. */
  comments?: boolean | null | undefined;
}

/** Вторая фаза выборки: пайплайн и апрувы списка и MR с сессией вне списка. */
export interface MrDetailsResult {
  details: MrDetail[];
  tracked: Mr[];
}

/** MR списка до запроса деталей: участники нужны фильтру, головной коммит - проверкам GitHub. */
export interface ParsedMr {
  mr: Mr;
  assignees: string[];
  reviewers: string[];
  headSha: string;
}

/** Предел MR GitHub с деталями: цена - REST-вызовы на каждый MR (NFR-2001, ADR-0008). */
export const MAX_DETAILED = 200;
/** Одновременных задач деталей; процессов CLI при этом не больше предела пула плагина. */
export const MR_CONCURRENCY = 6;

const FILTERS: readonly string[] = ['all', 'author', 'assigned', 'review'];
const INTENTS: readonly string[] = ['review', 'rework', 'ci'];
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export const isSha = (value: string): boolean => SHA.test(value);

export const mrKey = (ref: MrRef): string => `${ref.kind}:${ref.host}/${ref.path.toLowerCase()}!${ref.number}`;

export const mrUrl = (ref: MrRef): string =>
  ref.kind === 'github' ? `https://github.com/${ref.path}/pull/${ref.number}` : `https://${ref.host}/${ref.path}/-/merge_requests/${ref.number}`;

/** Первое сообщение сессии. Собирается из проверенной ссылки: название, ветки и автор MR (чужой текст) в него не попадают. */
export function mrPrompt(ref: MrRef, intent: MrIntent, template: string = DEFAULT_PROMPTS[`mr.${intent}`].text): string {
  return fillPrompt(template, { mr_url: mrUrl(ref) });
}

// ---------- проверка аргументов каналов ----------

export interface MrListArgs {
  projectId: string;
  filter: MrFilter;
  tracked: MrRef[];
  /** «Обновить»: перед выборкой вход проверяется заново. */
  recheck: boolean;
}

export function validateMrListArgs(projectId: unknown, filter: unknown, tracked: unknown, recheck: unknown): MrListArgs | null {
  if (typeof projectId !== 'string' || typeof filter !== 'string' || !FILTERS.includes(filter) || typeof recheck !== 'boolean') return null;
  if (!Array.isArray(tracked) || tracked.length > MAX_TRACKED) return null;
  const refs: MrRef[] = [];
  for (const item of tracked) {
    const ref = validateRef(item);
    if (!ref) return null;
    refs.push(ref);
  }
  return { projectId, filter: filter as MrFilter, tracked: refs, recheck };
}

/** Номер выборки для mrs:details; null - аргумент некорректен. */
export const validateMrDetailsArgs = (id: unknown): number | null => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null);

/** Что присылает вид при старте сессии по MR: проверяемая ссылка и намерение, без названий и веток. */
export interface MrStart {
  mr: MrRef;
  intent: MrIntent;
  /** Своя кнопка запуска: промпт берётся у неё, а не у намерения. */
  button?: string;
}

/** Аргумент старта сессии по MR: лишние поля игнорируются; null - аргумент некорректен. */
export function validateMrStart(value: unknown): MrStart | null {
  if (typeof value !== 'object' || value === null) return null;
  const { mr, intent, task, jira } = value as Record<string, unknown>;
  // Один старт - один объект: MR вместе с задачей или Jira - отказ, как в ai-cyborg (validateSessionStart).
  if (task !== undefined || jira !== undefined) return null;
  const ref = validateRef(mr);
  if (!ref || typeof intent !== 'string' || !INTENTS.includes(intent)) return null;
  const button = buttonOf(value);
  return { mr: ref, intent: intent as MrIntent, ...(button !== undefined && { button }) };
}

// ---------- разбор ----------

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

const names = (value: unknown, field: string): string[] =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) => {
        const name = typeof item === 'string' ? item : (item as Record<string, unknown> | null)?.[field];
        return typeof name === 'string' && name ? [name] : [];
      })
    : [];

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function stateOf(kind: TrackerKind, r: Record<string, unknown>): MrState {
  const state = str(r.state);
  if (kind === 'github') return r.merged === true ? 'merged' : state === 'closed' ? 'closed' : 'open';
  return state === 'merged' ? 'merged' : state === 'closed' || state === 'locked' ? 'closed' : 'open';
}

export interface MrSource {
  kind: TrackerKind;
  host: string;
  path: string;
  repos: string[];
}

/** raw - элемент списка (для GitHub уже сведённый jq-фильтром) либо ответ по одному MR. me - пользователь хоста либо undefined. */
export function parseMr(source: MrSource, raw: unknown, me: string | undefined): ParsedMr | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const number = source.kind === 'github' ? r.number : r.iid;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) return null;
  const ref: MrRef = { kind: source.kind, host: source.host, path: source.path, number };
  let author: string;
  let sourceBranch: string;
  let targetBranch: string;
  let assignees: string[];
  let reviewers: string[];
  let headSha: string;
  if (source.kind === 'github') {
    author = str(r.user);
    // Ветка своего репозитория - как есть; из форка (в том числе удалённого) - «владелец:ветка».
    sourceBranch = typeof r.head_repo === 'string' && same(r.head_repo, source.path) ? str(r.head_ref) : str(r.head_label) || str(r.head_ref);
    targetBranch = str(r.base_ref);
    assignees = names(r.assignees, 'login');
    reviewers = names(r.reviewers, 'login');
    headSha = str(r.head_sha);
  } else {
    author = str((r.author as Record<string, unknown> | null)?.username);
    sourceBranch = str(r.source_branch);
    targetBranch = str(r.target_branch);
    assignees = names(r.assignees, 'username');
    reviewers = names(r.reviewers, 'username');
    headSha = str(r.sha);
  }
  const mr: Mr = {
    ...ref,
    key: mrKey(ref),
    title: str(r.title),
    author,
    sourceBranch,
    targetBranch,
    draft: r.draft === true,
    state: stateOf(source.kind, r),
    pipeline: null,
    approvals: null,
    url: mrUrl(ref),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    own: !!me && !!author && same(author, me),
    // Без заметок замечаний нет; есть ли нерешённые треды, скажут детали.
    comments: source.kind === 'gitlab' && r.user_notes_count === 0 ? false : null,
    repos: source.repos,
  };
  return { mr, assignees, reviewers, headSha };
}

export const toMr = (source: MrSource, raw: unknown, me: string | undefined): Mr | null => parseMr(source, raw, me)?.mr ?? null;

/** Фильтр по полной выборке: без логина «author», «assigned» и «review» не отдают ничего. */
export function filterMrs(items: ParsedMr[], filter: MrFilter, me: string | undefined): ParsedMr[] {
  if (filter === 'all') return items;
  if (!me) return [];
  const has = (list: string[]): boolean => list.some((name) => same(name, me));
  if (filter === 'author') return items.filter((item) => has([item.mr.author]));
  return items.filter((item) => has(filter === 'assigned' ? item.assignees : item.reviewers));
}

// ---------- сводки ----------

export interface CheckRun {
  status?: string;
  conclusion?: string | null;
}

export interface CombinedStatus {
  state?: string;
  total_count?: number;
}

export const NO_PIPELINE = 'нет пайплайна';

export function githubPipeline(runs: CheckRun[], combined: CombinedStatus | null): string {
  const statuses = combined && typeof combined.total_count === 'number' ? combined.total_count : 0;
  if (!runs.length && !statuses) return NO_PIPELINE;
  const state = statuses > 0 ? combined?.state : undefined;
  const concluded = (...values: string[]): boolean => runs.some((run) => run.conclusion != null && values.includes(run.conclusion));
  if (concluded('failure', 'timed_out', 'action_required') || state === 'failure' || state === 'error') return 'упал';
  if (runs.some((run) => run.status === 'in_progress')) return 'идёт';
  if (runs.some((run) => ['queued', 'waiting', 'requested', 'pending'].includes(run.status ?? '')) || state === 'pending') return 'ожидает';
  if (concluded('cancelled')) return 'отменён';
  return 'успешен';
}

const GITLAB_PIPELINE: Record<string, string> = { success: 'успешен', failed: 'упал', running: 'идёт', pending: 'ожидает', canceled: 'отменён' };

/** status - head_pipeline.status либо null, если пайплайна нет. */
export const gitlabPipeline = (status: string | null): string => (status === null ? NO_PIPELINE : (GITLAB_PIPELINE[status] ?? status));

export const approvalsText = (count: number, required?: number): string =>
  required !== undefined && required > 0 ? `апрувов: ${count} из ${required}` : `апрувов: ${count}`;

/** Ревью в хронологическом порядке: у каждого логина решает последнее среди APPROVED, CHANGES_REQUESTED, DISMISSED. */
export function githubApprovals(reviews: { login?: unknown; state?: unknown }[]): number {
  const last = new Map<string, string>();
  for (const { login, state } of reviews) {
    if (typeof login !== 'string' || typeof state !== 'string') continue;
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED') last.set(login.toLowerCase(), state);
  }
  return [...last.values()].filter((state) => state === 'APPROVED').length;
}

/** Есть нерешённый тред; узлы discussions из GraphQL GitLab. */
export function gitlabOpenThreads(discussions: unknown): boolean {
  return Array.isArray(discussions) && discussions.some((d: unknown) => typeof d === 'object' && d !== null && (d as Record<string, unknown>).resolvable === true && (d as Record<string, unknown>).resolved !== true);
}

/** Отзыв не автора с замечаниями или просьбой изменений. */
export function githubCommented(reviews: { login?: unknown; state?: unknown }[], author: string): boolean {
  return reviews.some(
    ({ login, state }) => typeof login === 'string' && !same(login, author) && (state === 'COMMENTED' || state === 'CHANGES_REQUESTED'),
  );
}

/** Ссылка на MR из его адреса (метка сессии хранит адрес, а в памяти плагина ссылки нет); не адрес MR - null. Ссылка проверяется как аргумент канала. */
export function refOfMrUrl(url: string): MrRef | null {
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url);
  if (github) return validateRef({ kind: 'github', host: 'github.com', path: github[1], number: Number(github[2]) });
  const gitlab = /^https:\/\/([^/]+)\/(.+)\/-\/merge_requests\/(\d+)$/.exec(url);
  if (gitlab) return validateRef({ kind: 'gitlab', host: gitlab[1], path: gitlab[2], number: Number(gitlab[3]) });
  return null;
}
