import { SWITCH_RISK_ARGS } from './args.ts';
import { REPO_SCOPES } from './filters.ts';
import type { Run } from './queries.ts';

// Конфиг репозитория недоверенный: прежде чем git выпишет файлы или прочитает объект, проверяется, не запустит ли он при этом команду из конфига.
// Выписывание запускает smudge-фильтры, а в partial clone любое чтение недостающего объекта - докачку транспортом из конфига
// (core.sshCommand, remote.*.uploadpack). Транспорты закрыты у всех запусков (`SAFE_ENV`), отказ здесь - второй рубеж с понятной причиной.

/** Первая строка причины, с которой git отказал: без `error: ` и `fatal: `. */
export function firstLine(stderr: string): string {
  const line = stderr.split('\n').find((l) => l.trim() !== '') ?? '';
  return line.trim().replace(/^(error|fatal): /, '');
}

/** Опасные ключи слоёв репозитория по порядку конфига; не удалось прочитать конфиг - исключение. */
async function riskKeys(run: Run, root: string): Promise<string[]> {
  const result = await run(SWITCH_RISK_ARGS, root, { env: { LC_ALL: 'C' } });
  // Код 1 у `--get-regexp` - «совпадений нет».
  if (result.code === 1 && !result.truncated) return [];
  if (result.code !== 0 || result.truncated) throw new Error(`не удалось проверить конфиг репозитория: ${firstLine(result.stderr) || `код ${String(result.code ?? result.signal)}`}`);
  const cfg = result.stdout.split('\0');
  const keys: string[] = [];
  for (let i = 0; i + 1 < cfg.length; i += 2) if (REPO_SCOPES.has(cfg[i] ?? '')) keys.push(cfg[i + 1] ?? '');
  return keys;
}

/** Первый ключ, из-за которого смена ветки запустила бы команду из конфига; `null` - таких нет. */
export async function switchRisk(run: Run, root: string): Promise<string | null> {
  return (await riskKeys(run, root))[0] ?? null;
}

/** Ключ partial clone: чтение объектов запустило бы докачку командой из конфига. Фильтры и команды git-lfs - не partial clone: их разбирает `filters.ts`. */
export async function partialCloneKey(run: Run, root: string): Promise<string | null> {
  return (await riskKeys(run, root)).find((key) => !key.startsWith('filter.') && !key.startsWith('lfs.')) ?? null;
}

/** Причина отказа читающего члена в partial clone. */
export const partialCloneRefusal = (key: string): string => `в конфиге репозитория задан ${key}: это partial clone, git докачал бы объекты командой из конфига; посмотрите в терминале`;
