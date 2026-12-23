// Команда проекта перед запуском claude (FR-21018, PRELAUNCH_GATE из src/main/claude-args.ts ai-cyborg). Что выполнять и где это подтверждено, решает
// поставщик `cyborg.prelaunch` (плагин managed-env); здесь - только запуск: команда идёт оболочке входа переменной и встаёт перед проверкой входа.
import type { AskDialog, LaunchSpec } from '@cyborg-harness/contracts';

/** Команда проекта - только локальным сессиям этого агента: на хосте SSH и в простом терминале она не выполняется. */
export const PRELAUNCH_AGENT = 'agent-claude-code';
export const PRELAUNCH_ENV = 'CYBORG_PRELAUNCH';
/** Команду берут только у этого плагина: она выполняется оболочкой, а контракт с тем же именем может отдать кто угодно. */
export const PRELAUNCH_PROVIDER = 'managed-env';

/** Поставщик был и пропал (хост перезапускается, плагин выключен): молча без команды сессия не стартует. */
export const PRELAUNCH_GONE: AskDialog = {
  kind: 'ask',
  title: 'Запустить без команды перед запуском?',
  message: 'Плагин «Окружение» сейчас не работает, поэтому команда проекта перед запуском Claude, если она задана, не выполнится. Её переменных у сессии не будет.',
  buttons: [
    { id: 'cancel', label: 'Отмена' },
    { id: 'skip', label: 'Запустить без команды' },
  ],
};

/** Функция, а не голый eval: аргументы claude иначе достались бы команде как её собственные (их разбирает `. nvm.sh`). */
export const PRELAUNCH_GATE = [
  'cyborg_cwd=$PWD',
  'cyborg_prelaunch() { eval "$CYBORG_PRELAUNCH"; }',
  'if cyborg_prelaunch; then :; else',
  '  cyborg_code=$?',
  "  printf '\\n\\033[1mКоманда перед запуском Claude завершилась с ошибкой (код %s).\\033[0m Её окружение могло не примениться. Команда задана в окне «Окружение».\\n\\n' \"$cyborg_code\"",
  "  printf 'Enter - всё равно запустить Claude, Ctrl+C - закрыть вкладку.\\n'",
  '  read -r _ || exit 1',
  'fi',
  'set +eu',
  'cd "$cyborg_cwd" || exit 1',
  'unset CYBORG_PRELAUNCH',
].join('\n');

/**
 * Скрипт с командой закреплён правилом `pty` этого плагина, поэтому поставщик агента мог бы прислать его сам и выполнить своё без подтверждения:
 * команду в запуск добавляет только `withPrelaunch`.
 */
export function assertNoPrelaunch(spec: LaunchSpec): void {
  if (spec.env[PRELAUNCH_ENV] !== undefined || (spec.args[0] === '-lc' && spec.args[1]?.includes(PRELAUNCH_ENV))) {
    throw new Error('Запуск отменён: агент сам задал команду перед запуском');
  }
}

/** Запуск `$SHELL -lc <скрипт> ...` с командой впереди скрипта; сам текст команды - только переменной, не аргументом. */
export function withPrelaunch(spec: LaunchSpec, command: string): LaunchSpec {
  const script = spec.args[1];
  if (spec.program !== '$SHELL' || spec.args[0] !== '-lc' || script === undefined) throw new Error('Запуск отменён: команду перед запуском некуда добавить');
  return { ...spec, args: ['-lc', `${PRELAUNCH_GATE}\n${script}`, ...spec.args.slice(2)], env: { ...spec.env, [PRELAUNCH_ENV]: command } };
}
