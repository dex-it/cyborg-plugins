import type { PluginOs } from '@cyborg-harness/contracts';
import { ROOT_ARGS } from './args.ts';
import { dirname, within } from './posix.ts';
import type { Run } from './queries.ts';

// Рабочее дерево определяется по каталогу `.git`, а не по конфигу репозитория: `core.worktree` увёл бы git читать и переписывать другой каталог,
// а ключи фильтров и хуков собирались бы не там, где git их встретит.

/** `run` - запуск git без `GIT_WORK_TREE`: так виден тот каталог, который git выбрал бы сам. */
export function createWorkTree(run: Run, fs: NonNullable<PluginOs['fs']>) {
  const hasDotGit = async (dir: string): Promise<boolean> => (await fs.stat(`${dir}/.git`).catch(() => undefined)) !== undefined;
  const topOf = async (dir: string): Promise<string | undefined> => {
    const result = await run(ROOT_ARGS, dir);
    return result.code === 0 && !result.truncated ? result.stdout.trim() : undefined;
  };
  return {
    /**
     * Ближайший вверх от `dir` каталог с `.git`; `undefined` - не репозиторий. У проекта-подкаталога `.git` выше области чтения и не виден:
     * тогда корень называет git. `core.worktree`, уводящий в сторону от `dir`, - отказ.
     */
    async workTree(dir: string): Promise<string | undefined> {
      if (await hasDotGit(dir)) return dir;
      const top = await topOf(dir);
      if (top === undefined) return undefined;
      const real = await fs.realpath(dir);
      if (real !== top && within(top, real) === null) throw new Error(`core.worktree в конфиге репозитория уводит git из ${dir}`);
      for (let at = real; at !== top; at = dirname(at)) {
        if (await hasDotGit(at)) return at;
      }
      return top;
    },
    /** git в `dir` работает с самим `dir`. */
    async ownTree(dir: string): Promise<boolean> {
      // git отдаёт настоящий путь, поэтому разрешается только `dir`: чужое дерево вне области чтения и не нужно открывать.
      return (await topOf(dir)) === (await fs.realpath(dir));
    },
  };
}
