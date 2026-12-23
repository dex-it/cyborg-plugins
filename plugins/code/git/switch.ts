import type { GitSwitchResult } from '@cyborg-plugins/contracts';
import { SWITCH_ARGS } from './args.ts';
import { filterOverrides, type FilterHost } from './filters.ts';
import { gitBranches, type Run } from './queries.ts';
import { firstLine, switchRisk } from './risk.ts';

// Смена ветки (`gitSwitch` и `repoSwitchRisk` ai-cyborg): репозиторий меняется единственной командой `git switch` и только когда она не запустит команду из конфига.
// Решения «репозиторий проекта» и «работает сессия» принимает вызывающая сторона (`index.ts`): здесь только git.

/** Срок самой смены: выписывание файлов большого репозитория долгое, а убитая посередине смена оставляет `index.lock`. */
export const SWITCH_TIMEOUT_MS = 10 * 60_000;

/** Только ветка из `branches`: имя не уходит в git опцией. Незакоммиченные правки git переносит сам или отказывает. */
export async function gitSwitch(run: Run, host: FilterHost, root: string, branch: string): Promise<GitSwitchResult> {
  try {
    const { local, remote } = await gitBranches(run, root);
    if (branch.startsWith('-') || (!local.includes(branch) && !remote.includes(branch))) return { error: `Ветки ${branch} нет` };
    const risk = await switchRisk(run, root);
    if (risk) return { error: `в конфиге репозитория задан ${risk}: при смене ветки git запустил бы команду из него, переключите ветку в терминале` };
    // Фильтры репозитория сюда не доходят (отказ выше), перекрытие выключает хуки из конфига - как `core.hooksPath=/dev/null` выключает файловые.
    const env = await filterOverrides(host, root);
    if (env === null) return { error: 'Не git-репозиторий' };
    const result = await run([...SWITCH_ARGS, branch], root, { env, timeoutMs: SWITCH_TIMEOUT_MS });
    if (result.code === 0) return {};
    return { error: firstLine(result.stderr) || 'git switch не выполнен' };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
