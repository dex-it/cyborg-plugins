// Дерево сессии настройки (D-55, ai-cyborg: src/main/session-tree.ts): worktree того же репозитория, где сейчас рабочий каталог сессии, иначе сам репозиторий.
// Плагину git не нужен: у worktree на месте `.git` лежит файл `gitdir: <общий каталог>/worktrees/<имя>`. Связанное worktree вне репозиториев
// проекта шлюз читает по `workspace.worktrees` (`session-isolation` заводит worktree внутри - `<репозиторий>/.claude/worktrees/`).

import type { PassportFs } from './files.ts';
import { normalize, resolve } from './paths.ts';

const parentOf = (dir: string): string => dir.slice(0, dir.lastIndexOf('/')) || '/';

/** Общий каталог git корня рабочей копии; `.git` в каталоге нет или он не читается - `null`. */
export async function gitCommonDir(fs: PassportFs, root: string): Promise<string | null> {
  try {
    const entry = (await fs.list(root)).find((e) => e.name === '.git');
    if (!entry) return null;
    if (entry.kind === 'dir') return `${await fs.realpath(root)}/.git`;
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readText(`${root}/.git`))?.[1];
    if (!gitdir) return null;
    return resolve(root, gitdir).replace(/\/worktrees\/[^/]+$/, '');
  } catch {
    return null;
  }
}

export async function sessionTree(fs: PassportFs, repo: string, cwd: string | undefined): Promise<string> {
  if (cwd === undefined) return repo;
  const home = normalize(repo);
  for (let dir = normalize(cwd); dir !== home && dir !== '/'; dir = parentOf(dir)) {
    let marked: boolean;
    try {
      marked = (await fs.list(dir)).some((e) => e.name === '.git');
    } catch {
      return repo;
    }
    if (!marked) continue;
    const [own, common] = await Promise.all([gitCommonDir(fs, repo), gitCommonDir(fs, dir)]);
    return own !== null && own === common ? dir : repo;
  }
  return repo;
}
