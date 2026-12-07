// Выбор PR/MR для подстановки `{pr}` кнопок-команд (фича 12, FR-12003): по ветке сессии среди открытых PR/MR проекта, не только своих.
// Перенос src/renderer/command-values.ts и `prOfSession` ai-cyborg; наружу - `cyborg.pr-lookup`, так что кнопки от трекеров не зависят.

import type { PrLookup, PrLookupResult } from '@cyborg-plugins/contracts';
import type { Mr } from './mrs-model.ts';
import type { MrsService } from './mrs-service.ts';
import { mrNumber } from './mrs-view-model.ts';

export type PrPick = PrLookupResult;

/**
 * Открытый PR/MR с веткой источника `branch` в репозитории `repo`. Свой приоритетнее чужого: чужой берётся, только если своего нет.
 * PR/MR с одинаковой веткой источника и назначения не берётся: в одном репозитории так не бывает, это PR из форка (его `main` не ветка сессии).
 * Несколько подходящих на одном уровне - отказ с перечнем номеров: «тот самый» PR выбирает человек.
 */
export function pickPr(mrs: readonly Mr[], branch: string, repo: string): PrPick {
  const fits = mrs.filter((mr) => mr.state === 'open' && mr.sourceBranch === branch && mr.sourceBranch !== mr.targetBranch && mr.repos.includes(repo));
  const own = fits.filter((mr) => mr.own);
  const tier = own.length ? own : fits;
  const [only, ...others] = tier;
  if (only && others.length === 0) return { url: only.url };
  if (!only) return { reason: `у ветки ${branch} нет открытого PR/MR` };
  return { reason: `у ветки ${branch} несколько открытых PR/MR (${tier.map((mr) => mrNumber(mr.kind, mr.number)).join(', ')}): выберите нужный` };
}

export function createPrLookup(projects: () => Promise<readonly { readonly id: string; readonly repos: readonly string[] }[]>, mrs: Pick<MrsService, 'listMrs'>): PrLookup {
  return {
    async find({ repo, branch }) {
      for (const project of await projects()) {
        const root = project.repos.find((r) => repo === r || repo.startsWith(`${r}/`));
        if (root === undefined) continue;
        const list = await mrs.listMrs(project.id, 'all', [], false);
        if (list.error) throw new Error(list.error);
        if (!list.enabled.github && !list.enabled.gitlab) return { reason: 'в проекте не включены GitHub и GitLab: PR/MR не найти' };
        return pickPr(list.mrs, branch, root);
      }
      return { reason: 'каталог сессии не входит ни в один проект: PR/MR не найти' };
    },
  };
}
