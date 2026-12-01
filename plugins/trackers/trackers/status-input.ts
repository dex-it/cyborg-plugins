// Входные данные карточки «Статус»: то, что отдают выборки MR/PR (M-14) и Jira (M-15). Типы описаны здесь структурно и совпадают с их типами по полям, которые читает карточка:
// «Статус» ничего не запрашивает сам, он принимает готовые результаты (ai-cyborg: src/main/mrs.ts, src/main/jira.ts, src/renderer/status.ts).

import type { JiraListResult } from './jira-cli.ts';
import type { MrFilter, MrListResult } from './mrs-model.ts';

// MR и PR - типы выборки M-14 (mrs-model.ts) без копий.
export type { Mr, MrDetail, MrDetailsResult, MrIntent, MrListResult, MrState } from './mrs-model.ts';
export type { TrackerKind } from './refs.ts';

/** Выборки «Статуса»: свои MR и MR на ревью. */
export type MrFilterKind = Extract<MrFilter, 'author' | 'review'>;

// Jira - типы M-15 (jira-cli.ts) без копий.
export type { JiraCategory, JiraComment, JiraDetails, JiraDetailsResult, JiraIssue, JiraListResult } from './jira-cli.ts';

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
