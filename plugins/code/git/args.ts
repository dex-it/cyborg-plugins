// Аргументы всех запусков программы плагина. Каждый набор закреплён правилом `permissions.process` манифеста (тест `rules.test.ts` сверяет их дословно),
// поэтому добавить запуск здесь значит добавить правило там.

/**
 * Начало аргументов любого запуска: конфиг репозитория из каталога человека недоверенный (SAFE_CONFIG ai-cyborg).
 * `core.fsmonitor=false` - команда из `.git/config` не запускается, `core.hooksPath=/dev/null` - хуки тоже, `--no-optional-locks` - чтение не пишет в индекс
 * и не будит наше же слежение за `.git`.
 */
export const SAFE_ARGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'] as const;

/** Выражение для `config --get-regexp`: драйверы фильтров, которые исполнил бы `git status`. */
export const FILTER_KEY = String.raw`^filter\..+\.(clean|process|required)$`;
/**
 * Ключи, из-за которых git запустил бы команду из конфига репозитория: фильтры (smudge при смене ветки) и докачка partial clone транспортом из конфига.
 * Удалённый репозиторий становится источником докачки и по одному `partialclonefilter`, без `promisor`.
 */
export const SWITCH_RISK_KEY = String.raw`^(filter\.|extensions\.partialclone$|remote\..*\.(promisor|partialclonefilter)$)`;

const CONFIG = ['config', '--show-scope', '--null', '--name-only', '--get-regexp'] as const;

export const STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'] as const;
export const FILTER_CONFIG_ARGS = [...CONFIG, FILTER_KEY] as const;
export const LS_STAGE_ARGS = ['ls-files', '--stage', '-z'] as const;
export const FILES_ARGS = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'] as const;
export const ROOT_ARGS = ['rev-parse', '--show-toplevel'] as const;
export const BRANCH_ARGS = ['rev-parse', '--abbrev-ref', 'HEAD'] as const;
/** Размер объекта: `cat-file -s <HEAD:./путь>`. */
export const SIZE_ARGS = ['cat-file', '-s'] as const;
/** Содержимое объекта как есть: ни textconv, ни smudge-фильтр репозитория не запускаются. */
export const BLOB_ARGS = ['cat-file', 'blob'] as const;
export const REMOTES_ARGS = ['remote', '-v'] as const;
export const BRANCHES_ARGS = ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes'] as const;
export const SWITCH_RISK_ARGS = [...CONFIG, SWITCH_RISK_KEY] as const;
/** Подмодули со своим непроверенным конфигом `switch` не трогает, даже если репозиторий задал `submodule.recurse`; `--` - дальше только имя ветки, не флаг. */
export const SWITCH_ARGS = ['-c', 'submodule.recurse=false', 'switch', '--'] as const;

// Поиск (`search`, M-12): `git grep` и `git diff` только читают. Запрос идёт одним аргументом `-e<запрос>`: он не равен ни одному запрещённому флагу и не становится флагом git.
const GREP_BASE = ['grep', '-n', '-I', '--null', '--no-color'] as const;
/** Репозиторий: отслеживаемые и новые файлы без игнорируемых. */
export const GREP_REPO_ARGS = [...GREP_BASE, '--untracked'] as const;
/** Каталог вне репозитория: файлы целиком без игнорируемых. */
export const GREP_PLAIN_ARGS = [...GREP_BASE, '--no-index', '--exclude-standard'] as const;
/**
 * Изменения рабочего дерева и индекса против HEAD: только строки `+` и `-`, без внешнего diff и textconv. `core.quotePath=false` - пути не в ASCII без escape-последовательностей.
 * `--relative` - только изменения под каталогом запуска и пути от него: корень поиска бывает подкаталогом репозитория.
 * Драйверы clean-фильтров этой команде перекрываются тем же `GIT_CONFIG_*`, что у `status` (`filters.ts`).
 */
export const DIFF_ARGS = ['-c', 'core.quotePath=false', 'diff', 'HEAD', '-U0', '--no-ext-diff', '--no-textconv', '--no-color', '--no-prefix', '--no-renames', '--ignore-submodules=all', '--relative'] as const;
/** Новые файлы без игнорируемых: все их строки поиск по изменениям считает добавленными. */
export const UNTRACKED_ARGS = ['ls-files', '-z', '--others', '--exclude-standard'] as const;
/** Флаги `git grep`, которыми запрос или чужой вызов мог бы запустить программу или сменить область поиска. */
export const GREP_DENY = ['-O', '--open-files-in-pager', '-f', '--file', '--recurse-submodules', '--no-index', '--untracked', '--exclude-standard', '--no-exclude-standard'] as const;
