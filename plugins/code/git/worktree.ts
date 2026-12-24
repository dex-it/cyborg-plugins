import type { PluginOs } from '@cyborg-harness/contracts';
import { GIT_DIR_ARGS, ROOT_ARGS, WORKTREE_CONFIG_ARGS } from './args.ts';
import { REPO_SCOPES } from './filters.ts';
import { dirname, within } from './posix.ts';
import type { Run } from './queries.ts';

// Рабочее дерево определяется по каталогу `.git`, а не по конфигу репозитория: `core.worktree` увёл бы git читать и переписывать другой каталог,
// а ключи фильтров и хуков собирались бы не там, где git их встретит.

/** `run` - запуск git без `GIT_WORK_TREE`: так виден тот каталог, который git выбрал бы сам. */
export function createWorkTree(run: Run, fs: NonNullable<PluginOs['fs']>) {
  const hasDotGit = async (dir: string): Promise<boolean> => (await fs.stat(`${dir}/.git`).catch(() => undefined)) !== undefined;
  const answer = async (args: readonly string[], dir: string): Promise<string | undefined> => {
    const result = await run(args, dir);
    return result.code === 0 && !result.truncated ? result.stdout.trim() : undefined;
  };
  const topOf = (dir: string): Promise<string | undefined> => answer(ROOT_ARGS, dir);
  /** `core.worktree` репозитория не переставлял `top`: ключа нет, либо это подмодуль `X/.git/modules/<путь>` с деревом `X/<путь>`. */
  async function unmoved(dir: string, top: string): Promise<boolean> {
    const config = await run(WORKTREE_CONFIG_ARGS, dir);
    // Код 1 у `--get-regexp` - «совпадений нет»; не прочитать конфиг - не доверять.
    if (config.code === 1 && !config.truncated) return true;
    if (config.code !== 0 || config.truncated) return false;
    const fields = config.stdout.split('\0');
    if (!fields.some((scope, i) => i % 2 === 0 && REPO_SCOPES.has(scope))) return true;
    const [superproject, module] = (await answer(GIT_DIR_ARGS, dir))?.split('/.git/modules/') ?? [];
    return module !== undefined && [module, module.replaceAll('/modules/', '/')].some((path) => top === `${superproject ?? ''}/${path}`);
  }
  return {
    /**
     * Ближайший вверх от `dir` каталог с `.git`; `undefined` - не репозиторий. У проекта-подкаталога `.git` выше области чтения и не виден:
     * тогда корень называет git, и верить ему можно, только если `core.worktree` репозитория его не переставлял. Иначе - отказ.
     */
    async workTree(dir: string): Promise<string | undefined> {
      if (await hasDotGit(dir)) return dir;
      const top = await topOf(dir);
      if (top === undefined) return undefined;
      const real = await fs.realpath(dir);
      if (real === top || within(top, real) !== null) {
        for (let at = real; ; at = dirname(at)) {
          if (await hasDotGit(at)) return at;
          if (at === top) break;
        }
        if (await unmoved(dir, top)) return top;
      }
      throw new Error(`core.worktree в конфиге репозитория уводит git из ${dir}`);
    },
    /** git в `dir` работает с самим `dir`. */
    async ownTree(dir: string): Promise<boolean> {
      // git отдаёт настоящий путь, поэтому разрешается только `dir`: чужое дерево вне области чтения и не нужно открывать.
      return (await topOf(dir)) === (await fs.realpath(dir));
    },
  };
}
