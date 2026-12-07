// Поставка, на которой играются записи: настоящая `cyborg-plugin delivery` плагинов набора. Бандла `ai-cyborg` ещё нет (#35), поэтому набор повторяет его
// запланированный состав (`bundles/planned.json`): `task-trackers` и плагины ниже. С появлением бандла `BASE_BUNDLE` - он, а `EXTRA_PLUGINS` пуст.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveBundle } from '../../scripts/lib/bundles.ts';
import { checkRepo } from '../../scripts/lib/check-all.ts';
import { DECLARATION_FLAGS, findCyborgPlugin } from '../../scripts/lib/harness.ts';
import { REPO_ROOT } from '../../scripts/lib/util.ts';
import type { Problem } from '../../scripts/lib/util.ts';

export const BASE_BUNDLE = 'task-trackers';
export const EXTRA_PLUGINS = ['remote-sessions', 'project-passport', 'next-actions', 'claude-extensions', 'command-buttons'];

export interface Delivery {
  readonly root: string;
  readonly ids: readonly string[];
  readonly manifests: readonly { id: string }[];
}

export function buildDelivery(out: string): Delivery {
  const { catalog, bundles } = checkRepo(REPO_ROOT);
  const problems: Problem[] = [];
  const ids = [...resolveBundle(BASE_BUNDLE, bundles.bundles, problems), ...EXTRA_PLUGINS];
  if (problems.length > 0) throw new Error(problems.map((p) => `${p.where}: ${p.message}`).join('\n'));
  const dirs = ids.map((id) => {
    const plugin = catalog.plugins.find((p) => p.id === id);
    if (!plugin) throw new Error(`плагина ${id} нет в каталоге`);
    return plugin.dir;
  });
  const root = path.join(out, 'delivery');
  const run = spawnSync(process.execPath, [findCyborgPlugin(), 'delivery', ...dirs, '--out', root, ...DECLARATION_FLAGS], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`cyborg-plugin delivery завершился с кодом ${String(run.status)}:\n${run.stdout}${run.stderr}`);
  const manifests = ids.map((id) => JSON.parse(readFileSync(path.join(root, id, 'manifest.json'), 'utf8')) as { id: string });
  return { root, ids, manifests };
}
