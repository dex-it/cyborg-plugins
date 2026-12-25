import type { Terminal, TerminalReply } from '@cyborg-plugins/contracts';
import { ownTerminal, writeEnvFile, type RunHost } from './run-file.ts';
import { envNames, macFileLaunch, macLaunchText, NO_OVERLAY, noTerminalMessage, shellRefusal, terminalLaunch, type EnvOverlay, type TerminalLaunch } from './run-text.ts';

// `cyborg.terminal`: команда действия в окне системного терминала (FR-22012). Основа - `src/main/action-terminal.ts` ai-cyborg.
// Перед каждым запуском `run` поставщик сам спрашивает человека: контракт доступен любому плагину, а ядро вызывающего не называет. Нет окна или отказ - запуска нет.
// `runTrusted` - без вопроса: ядро отдаёт его только плагинам поставки (`bundledOnly`), а согласие на точный текст команды берёт сам вызывающий.
// То, что помешает запуску, потребитель узнаёт через `unavailable` до своих вопросов.

const MAX_ARGS = 256;
const MAX_LENGTH = 128 * 1024;

export type TerminalHost = Pick<RunHost, 'platform' | 'shell' | 'realpath' | 'stat' | 'findTerminal' | 'terminalVar' | 'overlay' | 'writeTemp' | 'launch' | 'confirmCommand'>;
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function checked(command: unknown): { argv: string[]; cwd: string } | { error: string } {
  const spec = typeof command === 'object' && command !== null ? (command as { argv?: unknown; cwd?: unknown }) : {};
  const { argv, cwd } = spec;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGS || !argv.every((word): word is string => typeof word === 'string' && !word.includes('\0')) || argv[0] === '')
    return { error: 'Нужна команда: список слов, первое - программа' };
  if (argv.reduce((sum, word) => sum + word.length, 0) > MAX_LENGTH) return { error: 'Команда слишком длинная для запуска в терминале' };
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0')) return { error: 'Нужен абсолютный каталог запуска' };
  return { argv: [...argv], cwd };
}

export function createTerminal(host: TerminalHost): Pick<Terminal, 'unavailable' | 'run' | 'runTrusted'> {
  const snapshot = async (): Promise<EnvOverlay> => {
    const live = (await host.overlay?.()) ?? NO_OVERLAY;
    return { set: { ...live.set }, unset: [...live.unset] };
  };
  const find = async (overlay: EnvOverlay) => (host.platform === 'linux' ? await host.findTerminal(await ownTerminal(host, overlay)) : null);

  /** Всё, что мешает открыть окно, без записи на диск. */
  async function probe(): Promise<{ error: string } | { shell: string | undefined; terminal: Awaited<ReturnType<typeof find>>; overlay: EnvOverlay }> {
    if (host.platform !== 'darwin' && host.platform !== 'linux') return { error: 'Запуск в терминале есть на macOS и Linux' };
    const shell = await host.shell();
    const refusal = shellRefusal(shell);
    if (refusal !== null) return { error: refusal };
    const overlay = await snapshot();
    const terminal = await find(overlay);
    if (host.platform === 'linux' && terminal === null) return { error: noTerminalMessage() };
    return { shell, terminal, overlay };
  }

  async function open(command: unknown, ask: boolean): Promise<TerminalReply> {
    const spec = checked(command);
    if ('error' in spec) return spec;
    const ready = await probe();
    if ('error' in ready) return ready;
    try {
      // Показывается и запускается физический каталог: ссылка, переставленная во время вопроса, ничего не меняет.
      const cwd = await host.realpath(spec.cwd);
      if ((await host.stat(cwd)).kind !== 'dir') return { error: `Каталог недоступен: ${spec.cwd}` };
      if (ask) {
        let approved: boolean;
        try {
          approved = await host.confirmCommand({ argv: [...spec.argv], cwd, ...envNames(ready.overlay) });
        } catch (error) {
          return { error: `Команда не запущена: ${messageOf(error)}` };
        }
        if (approved !== true) return { error: 'Команда не запущена: запуск не подтверждён' };
        if ((await host.realpath(cwd)) !== cwd) return { error: 'Каталог изменился, пока вы решали: запуск отменён' };
      }
      const envFile = await writeEnvFile(host, ready.overlay);
      let launchFile: Awaited<ReturnType<TerminalHost['writeTemp']>> | undefined;
      let result: { error?: string };
      try {
        let plan: TerminalLaunch;
        if (host.platform === 'darwin') {
          launchFile = await host.writeTemp('launch.sh', macLaunchText(envFile?.file ?? '', cwd, spec.argv));
          plan = macFileLaunch(launchFile.file);
        } else {
          plan = terminalLaunch('linux', ready.shell, cwd, spec.argv, ready.terminal ?? undefined, envFile?.file ?? '');
        }
        result = 'error' in plan ? plan : await host.launch(plan.program, plan.args, cwd);
      } catch (error) {
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      if (result.error) {
        await envFile?.remove();
        await launchFile?.remove();
        return { error: result.error };
      }
      return { ok: true };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    async unavailable() {
      const ready = await probe();
      return 'error' in ready ? ready.error : null;
    },
    // Второй аргумент вызывающего сюда не доходит: вопрос им не снять.
    run: (command) => open(command, true),
    runTrusted: (command) => open(command, false),
  };
}
