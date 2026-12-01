// Входные данные карточки «Статус»: то, что отдают выборки MR/PR (M-14) и Jira (M-15). Типы описаны здесь структурно и совпадают с их типами по полям, которые читает карточка:
// «Статус» ничего не запрашивает сам, он принимает готовые результаты (ai-cyborg: src/main/mrs.ts, src/main/jira.ts, src/renderer/status.ts).

export type TrackerKind = 'github' | 'gitlab';
export type MrState = 'open' | 'merged' | 'closed';
/** review - чужой MR; rework - замечания к своему; ci - упавший пайплайн своего MR (FR-11009). */
export type MrIntent = 'review' | 'rework' | 'ci';

export interface Mr {
  kind: TrackerKind;
  host: string;
  path: string;
  number: number;
  key: string;
  title: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  draft: boolean;
  state: MrState;
  /** Слово пайплайна («упал», «идёт», «ожидает», «успешен»); null - не получен. */
  pipeline: string | null;
  approvals: string | null;
  url: string;
  createdAt: string;
  updatedAt: string;
  /** Автор - пользователь хоста: действие «Доработать» вместо «Ревью». */
  own: boolean;
  /** В MR есть открытые замечания; undefined и null - не известно. */
  comments?: boolean | null | undefined;
  repos: string[];
}

/** Источник в ответе списка: у каждого своя ошибка либо примечание. */
export interface MrSourceResult {
  kind: TrackerKind;
  host: string;
  path: string;
  error?: string;
  note?: string;
}

export interface MrListResult {
  mrs: Mr[];
  sources: MrSourceResult[];
  tracked: Mr[];
  enabled: { github: boolean; gitlab: boolean };
  error?: string;
  /** Номер выборки для деталей; null - деталей не будет. */
  detailsId: number | null;
  awaiting: string[];
}

export interface MrDetail {
  key: string;
  pipeline: string | null;
  approvals: string | null;
  comments?: boolean | null | undefined;
}

export interface MrDetailsResult {
  details: MrDetail[];
  tracked: Mr[];
}

export type MrFilterKind = 'author' | 'review';

export type JiraCategory = 'new' | 'indeterminate' | 'done' | '';

export interface JiraIssue {
  key: string;
  summary: string;
  status: string;
  category: JiraCategory;
  type: string;
  priority: string;
  assignee: string | null;
  reporter: string | null;
  created: string;
  updated: string;
  labels: string[];
  description: string;
}

export interface JiraComment {
  author: string;
  created: string;
  text: string;
}

export interface JiraDetails {
  issue: JiraIssue;
  comments: JiraComment[];
  total: number;
}

export interface JiraListResult {
  issues: JiraIssue[];
  /** В выборке ровно предельное число задач: возможно, есть ещё. */
  truncated: boolean;
  problem?: string;
  error?: string;
  /** Проекты, по которым запрос не удался, когда по другим он удался: «KEY: причина». */
  notes?: string[];
}

export type JiraDetailsResult = { details: JiraDetails } | { problem?: string; error: string };

/** Проект, как его видит «Статус»: источники кода, Jira и репозитории. */
export interface StatusProject {
  id: string;
  name: string;
  trackers: { github: boolean; gitlab: boolean };
  jira?: { enabled: boolean };
  repos: readonly string[];
}

/** Один результат на все выборки проекта (ADR-0009): индикатор, карточка и полоса сессий читают один снимок. */
export interface Snapshot {
  projectId: string;
  /** Когда снимок собран, мс. */
  at: number;
  mine: MrListResult | null;
  review: MrListResult | null;
  jira: JiraListResult | null;
}

/** Источники и Jira включены хотя бы одним: без них кнопки «Статус» нет. */
export const hasStatusSources = (p: StatusProject | null): boolean => !!p && (p.trackers.github || p.trackers.gitlab || !!p.jira?.enabled);

/** У проекта включён источник кода (GitHub или GitLab). */
export const hasCodeHost = (p: StatusProject): boolean => p.trackers.github || p.trackers.gitlab;
