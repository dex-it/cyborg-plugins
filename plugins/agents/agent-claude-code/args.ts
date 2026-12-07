import type { LaunchRequest } from '@cyborg-harness/contracts';

/** Без токена и входа claude.ai сессия не продолжится, а Code Mode не включится: вкладка предлагает войти до запуска; сбой самой проверки запуск не держит. */
export const LOGIN_GATE = [
  'if [ -z "$CLAUDE_CODE_OAUTH_TOKEN$ANTHROPIC_API_KEY$ANTHROPIC_AUTH_TOKEN" ]; then',
  '  a=$(claude auth status --json 2>/dev/null </dev/null)',
  '  if printf %s "$a" | grep -q \'"loggedIn": *false\' && printf %s "$a" | grep -q \'"apiProvider": *"firstParty"\'; then',
  "    printf '\\n\\033[1mClaude Code не залогинен.\\033[0m Без входа сессия не продолжится, а Code Mode не включится.\\n\\n'",
  "    printf 'Enter - войти (claude auth login), Ctrl+C - закрыть вкладку.\\n'",
  '    read -r _ || exit 1',
  "    claude auth login || { printf '\\nВход не выполнен. Enter - закрыть.\\n'; read -r _; exit 1; }",
  '  fi',
  'fi',
].join('\n');

/**
 * Скрипт оболочки входа: PATH пользователя, а не меню приложений; перед claude - проверка входа; аргументы claude приходят как "$@".
 * Закреплён правилом `launch` манифеста и правилом `pty` плагина `sessions`: тест сверяет все три.
 */
export const LAUNCH_SCRIPT = `${LOGIN_GATE}\nexec claude --settings "$CYBORG_SETTINGS" "$@"`;

// Первый символ не дефис: id идёт в argv claude и не должен стать флагом.
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Что принимает `claude` в `--model` и `--effort`: список объявлен в `capabilities` (cyborg.agent 1.1). */
export const MODELS: readonly string[] = ['haiku', 'sonnet', 'opus', 'fable'];
export const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function choiceArgs(flag: '--model' | '--effort', value: string | undefined, allowed: readonly string[]): string[] {
  if (value === undefined) return [];
  // Значение идёт в argv claude, а приходит от модели и из данных документа: только из списка.
  if (!allowed.includes(value)) throw new Error(`${flag.slice(2)} - одно из: ${allowed.join(', ')}`);
  return [flag, value];
}

/** Сервер MCP сессии: имя в `--mcp-config` и в правилах настроек (`mcp__<имя>__<инструмент>`). */
export const MCP_SERVER = 'cyborg';

/**
 * Позиционные аргументы claude после `--settings` (FR-9002): `--plugin-dir=` встроенных модов, `--resume <id>`, `--append-system-prompt`, начальный промпт, `--add-dir <каталоги...>`.
 * Промпт стоит до `--add-dir`: тот вариадический (`--add-dir <directories...>`) и забрал бы промпт, стоящий после каталогов.
 */
export function claudeArgs(request: LaunchRequest, mcpFile?: string, pluginDirs: readonly string[] = []): string[] {
  // resumeId приходит из данных документа, а их правит не только плагин: чужая форма стала бы флагом claude.
  if (request.resumeId !== undefined && !SESSION_ID.test(request.resumeId)) throw new Error(`id сессии для --resume не годится: ${request.resumeId}`);
  const fragments = request.promptFragments ?? [];
  const dirs = request.extraDirs ?? [];
  return [
    ...choiceArgs('--model', request.model, MODELS),
    ...choiceArgs('--effort', request.effort, EFFORTS),
    // Через «=»: так ключ не забирает следующий аргумент.
    ...pluginDirs.map((dir) => `--plugin-dir=${dir}`),
    ...(request.resumeId ? ['--resume', request.resumeId] : []),
    ...(fragments.length > 0 ? ['--append-system-prompt', fragments.join('\n\n')] : []),
    // Через «=»: --mcp-config вариадический и иначе забрал бы промпт.
    ...(mcpFile !== undefined ? [`--mcp-config=${mcpFile}`] : []),
    ...(request.prompt ? [request.prompt] : []),
    ...(dirs.length > 0 ? ['--add-dir', ...dirs] : []),
  ];
}

/** Конфиг сервера MCP: токен - в окружении процесса claude, а не в файле и не в argv (их видят другие пользователи машины). */
export function mcpConfig(url: string): unknown {
  return { mcpServers: { [MCP_SERVER]: { type: 'http', url, headers: { Authorization: 'Bearer ${CYBORG_MCP_TOKEN}' } } } };
}
