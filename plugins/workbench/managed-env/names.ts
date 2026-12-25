// Имена, которые Cyborg ставит или снимает сам: порт reservedName и ownNotes из src/main/managed-env.ts ai-cyborg (0406ec7).
import type { NameCheck } from './env-vars.ts';

// Унаследованные маркеры делают сессию дочерней (PARENT_SESSION_VARS ai-cyborg), а MCP-конфиг и плагин родителя не должны уходить тому, у кого их нет.
export const INHERITED_SESSION_VARS: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CYBORG_CWD',
  'CYBORG_MCP',
  'CYBORG_PLUGIN',
];

/** Токены без привязки к хосту: при сборе доступов для хостов они не берутся (remote-sessions/auth.ts). */
export const HOST_AGNOSTIC_TOKEN_ENV: readonly string[] = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'];
/** Имена, которые демон хоста ставит из доступов git (companions/agentd, gitAuthEnv). */
export const isAuthEnvName = (name: string): boolean => /^(GH_TOKEN|GH_ENTERPRISE_TOKEN|GH_HOST|GITLAB_TOKEN|GITLAB_HOST|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/.test(name);

/** Имя, которое не дойдёт ни до одного процесса: служебные переменные сессий и CYBORG_*; null - имя принимается. */
export const reservedName: NameCheck = (name) => (INHERITED_SESSION_VARS.includes(name) || name.startsWith('CYBORG_') ? 'служебное имя Cyborg: его снимают у всех процессов' : null);

/** Где значение управляемой переменной не действует, потому что Cyborg ставит или снимает её сам; пусто - действует везде. */
export function ownNotes(name: string): string[] {
  const notes: string[] = [];
  if (name === 'TERM') notes.push('не действует в сессиях Claude (локальных и на хостах): Cyborg ставит её сам');
  // В локальной сессии ядро ставит `COLORTERM` под окружение, а не поверх; на хосте демон ставит поверх.
  if (name === 'COLORTERM') notes.push('не действует в сессиях Claude на хостах: демон ставит её сам');
  if (name === 'GH_PROMPT_DISABLED') notes.push('не действует в gh, glab и jira: Cyborg ставит её сам');
  if (name === 'NO_COLOR') notes.push('не действует в gh, glab, jira и claude plugin: Cyborg ставит её сам');
  if (HOST_AGNOSTIC_TOKEN_ENV.includes(name)) notes.push('не действует при сборе доступов gh и glab для хостов: Cyborg её снимает, чтобы токен не ушёл чужому хосту');
  if (name === 'SSH_ASKPASS_REQUIRE') notes.push('не действует в ssh к хостам: Cyborg ходит с BatchMode=yes, и ssh там ничего не спрашивает');
  if (isAuthEnvName(name)) notes.push('не действует в сессиях на хостах, когда Cyborg передал хосту доступ хостинга');
  if (name === 'GIT_TERMINAL_PROMPT' || name === 'GIT_SSH_COMMAND') notes.push('не действует в сессиях на хостах: демон ставит её сам');
  if (name === 'CLAUDE_CONFIG_DIR') notes.push('собственные чтения Cyborg - окно «Расширения» и редактор глобального CLAUDE.md - берут каталог из окружения, унаследованного при запуске Cyborg, а зеркало настройки для хостов всегда берёт ~/.claude');
  if (name === 'PATH') notes.push('при вычислении выражений берётся PATH логин-оболочки');
  if (name === 'CLAUDE_CODE_OAUTH_TOKEN') notes.push('на хостах действует, только когда в окне «Хосты», вкладка «Вход Claude», токен не задан');
  return notes;
}

export const OWN_NAMES_LOCAL = (name: string): boolean => name === 'TERM' || name.startsWith('CYBORG_') || INHERITED_SESSION_VARS.includes(name);
export const OWN_NAMES_REMOTE = (name: string): boolean => OWN_NAMES_LOCAL(name) || name === 'COLORTERM' || isAuthEnvName(name);
