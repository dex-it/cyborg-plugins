import type { JiraIssue, JiraListResult, Mr, MrListResult, Snapshot, StatusProject } from '../status-input.ts';

// Подставные данные «Статуса»: MR, задачи Jira, результаты выборок и проект. Источники трекеров здесь не вызываются.

let n = 0;
export function mr(extra: Partial<Mr> = {}): Mr {
  n++;
  return {
    kind: 'github', host: 'github.com', path: 'o/a', number: n, key: `github:github.com/o/a!${n}`, title: `Изменение ${n}`, author: 'me',
    sourceBranch: `feature/${n}`, targetBranch: 'main', draft: false, state: 'open', pipeline: 'успешен', approvals: 'апрувов: 0', url: '',
    createdAt: '', updatedAt: '', own: true, comments: false, repos: ['/w/a'], ...extra,
  };
}

export function issue(key: string, extra: Partial<JiraIssue> = {}): JiraIssue {
  return { key, summary: `Задача ${key}`, status: 'X', category: '', type: '', priority: '', assignee: null, reporter: null, created: '', updated: '', labels: [], description: '', ...extra };
}

export const listOf = (mrs: Mr[], extra: Partial<MrListResult> = {}): MrListResult => ({
  mrs, sources: [{ kind: 'github', host: 'github.com', path: 'o/a' }], tracked: [], enabled: { github: true, gitlab: false }, detailsId: null, awaiting: [], ...extra,
});

export const jiraOf = (issues: JiraIssue[], extra: Partial<JiraListResult> = {}): JiraListResult => ({ issues, truncated: false, ...extra });

export const project = (extra: Partial<StatusProject> = {}): StatusProject => ({ id: 'p1', name: 'Smoke', trackers: { github: true, gitlab: false }, jira: { enabled: true }, repos: ['/w/a'], ...extra });

export const snapshot = (extra: Partial<Snapshot> = {}): Snapshot => ({ projectId: 'p1', at: 1000, mine: null, review: null, jira: null, ...extra });
