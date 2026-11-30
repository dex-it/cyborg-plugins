// Фича 18 «Запуск файла»: тексты и разбор команды без обращения к ОС. Основа - `src/main/run-file.ts` и `run-terminal.ts` ai-cyborg.
// Всё, что попадёт в процесс, - постоянные строки этого файла; имя файла, каталог и интерпретатор из shebang доходят до программ только отдельными аргументами (NFR-18001).

/** Управляющие символы, перевод строки и двунаправленные метки (`CONTROL` ai-cyborg): имя файла и shebang с ними не запускаются. */
export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export const HEAD_BYTES = 256;
export const INTERPRETERS: Readonly<Record<string, string>> = { '.sh': 'bash', '.py': 'python3', '.js': 'node', '.mjs': 'node', '.cjs': 'node' };

const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
/** Строка в одинарных кавычках для sh: одинарная кавычка внутри закрывает и открывает кавычки заново. */
export const shQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
/** Как shlex.quote: безопасное слово как есть, иначе `shQuote`. Только для показа человеку: к исполнению эта строка отношения не имеет. */
export const shellQuote = (word: string): string => (SAFE.test(word) ? word : shQuote(word));
export const displayCommand = (command: readonly string[]): string => command.map(shellQuote).join(' ');

/** Первая строка `#!`: интерпретатор - абсолютный путь, остаток - один аргумент, как в ядре Linux. `text` - начало файла (до 256 байт), `bytes` - сколько байт оно покрывает. */
export function parseShebang(text: string, bytes: number, size: number): string[] | null {
  const nl = text.indexOf('\n');
  if (nl < 0 && size > bytes) return null;
  const line = nl < 0 ? text : text.slice(0, nl);
  // Шлюз ядра читает файл как UTF-8 с заменой: негодная последовательность становится U+FFFD (ai-cyborg отказывал на `fatal: true`).
  if (line.includes('�') || CONTROL.test(line)) return null;
  const rest = line.slice(2).trimStart();
  const space = rest.indexOf(' ');
  const interpreter = space < 0 ? rest : rest.slice(0, space);
  if (!interpreter.startsWith('/')) return null;
  const arg = space < 0 ? '' : rest.slice(space).trim();
  return [interpreter, ...(arg ? [arg] : [])];
}

// Переменные, которые Cyborg, запущенный из сессии, унаследовал бы от неё (`INHERITED_SESSION_VARS` ai-cyborg), и две переменные хуков сессии.
// `CYBORG_MCP_TOKEN` добавлен плагином: токен сессии MCP не должен оказаться в окружении запущенного файла.
export const SESSION_VARS: readonly string[] = [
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
  'CYBORG_EVENTS',
  'CYBORG_SETTINGS',
  'CYBORG_MCP_TOKEN',
];

// Постоянный текст: пользовательские данные доходят до него только аргументами ($1 - каталог, дальше - команда).
export const RUN_SCRIPT: string = [
  `unset ${SESSION_VARS.join(' ')}`,
  'trap : INT',
  'cd -- "$1" || { echo "Каталог недоступен: $1"; read -r _; exit 1; }',
  'shift',
  '"$@"',
  'code=$?',
  'echo',
  'echo "[Код выхода $code] Нажмите Enter, чтобы закрыть окно"',
  'read -r _',
].join('\n');

export const MAC_SCRIPT: readonly string[] = [
  'on run argv',
  'set cmd to "exec"',
  'repeat with a in argv',
  'set cmd to cmd & " " & quoted form of (a as text)',
  'end repeat',
  'tell application "Terminal"',
  'activate',
  'do script cmd',
  'end tell',
  'end run',
];

/** Эмуляторы терминала Linux в порядке попыток. `$TERMINAL` из ai-cyborg не поддержан: ядро запускает только программы, названные в манифесте. */
export const TERMINALS = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'kitty', 'alacritty', 'wezterm', 'foot', 'xterm'] as const;

/** Как эмулятор принимает команду: argv поэлементно, формы с одной строкой команды не используются. `target` - имя настоящей программы за `x-terminal-emulator`. */
export function termArgs(terminal: string, inner: readonly string[], target?: string): string[] {
  const base = terminal === 'x-terminal-emulator' ? (target ?? terminal) : terminal;
  switch (base) {
    case 'gnome-terminal':
      return ['--', ...inner];
    case 'xfce4-terminal':
      return ['-x', ...inner];
    case 'kitty':
    case 'foot':
      return [...inner];
    case 'wezterm':
      return ['start', '--', ...inner];
    default:
      return ['-e', ...inner];
  }
}

// RUN_SCRIPT написан на POSIX sh, а читает его логин-оболочка: эти его не разберут, и окно закрылось бы молча.
const NOT_SH = new Set(['fish', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'pwsh']);

export type TerminalLaunch = { program: string; args: string[] } | { error: string };

/** Запуск внешнего терминала с командой в каталоге `dir`; своего pty нет. Эмулятор Linux назван `terminal`, у macOS он не нужен. */
export function terminalLaunch(platform: string, shell: string | undefined, dir: string, command: readonly string[], terminal?: { name: string; target?: string }): TerminalLaunch {
  const base = (shell ?? '').slice((shell ?? '').lastIndexOf('/') + 1);
  if (NOT_SH.has(base)) return { error: `Логин-оболочка ${base} не разбирает скрипт запуска (нужна оболочка семейства sh: bash, zsh, dash, ksh). Запустите файл из своего терминала.` };
  if (platform === 'darwin') {
    // quoted form of кавычит под sh, а разбирает логин-оболочка: fish читает `\'` в кавычках иначе.
    if ([dir, ...command].some((word) => word.includes('\\'))) return { error: 'Путь или команда с обратной косой чертой на macOS не запускаются' };
    return { program: 'osascript', args: [...MAC_SCRIPT.flatMap((line) => ['-e', line]), '/bin/sh', '-c', RUN_SCRIPT, 'cyborg-run', dir, ...command] };
  }
  if (platform !== 'linux') return { error: 'Запуск в терминале есть на macOS и Linux' };
  if (terminal === undefined) return { error: noTerminalMessage() };
  const inner = [shell || '/bin/bash', '-lc', RUN_SCRIPT, 'cyborg-run', dir, ...command];
  return { program: terminal.name, args: termArgs(terminal.name, inner, terminal.target) };
}

export const noTerminalMessage = (): string =>
  `Не найден эмулятор терминала. Искали в PATH: ${TERMINALS.join(', ')}. Установите один из них: другие эмуляторы плагин не запускает (ядро пускает только программы из манифеста).`;

/** Окно подтверждения: текст идёт из данных, которые человек должен увидеть до запуска. */
export interface RunWarning {
  readonly file: string;
  readonly dir: string;
  readonly command: readonly string[];
  readonly changed: boolean;
}

export function warningText(p: RunWarning): { message: string; detail: string } {
  return {
    message: 'Запустить файл в терминале?',
    detail: [
      ...(p.changed ? ['Файл изменён с прошлого одобрения: содержимое либо команда запуска уже не те.', ''] : []),
      `Файл: ${p.file}`,
      `Каталог: ${p.dir}`,
      `Команда: ${displayCommand(p.command)}`,
      '',
      'Файл выполнится с правами вашего пользователя и может изменить или удалить ваши данные. Запускайте только файл, которому доверяете.',
    ].join('\n'),
  };
}
