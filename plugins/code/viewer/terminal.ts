import type { Terminal, TerminalReply } from '@cyborg-plugins/contracts';
import { ownTerminal, writeEnvFile, type RunHost } from './run-file.ts';
import { macFileLaunch, macLaunchText, NO_OVERLAY, noTerminalMessage, shellRefusal, terminalLaunch, type TerminalLaunch } from './run-text.ts';

// `cyborg.terminal`: команда действия в окне системного терминала (FR-22012). Основа - `src/main/action-terminal.ts` ai-cyborg.
// Одобрения здесь нет: команду одобряет потребитель, а то, что помешает запуску, он узнаёт через `unavailable` до своего вопроса.

const MAX_ARGS = 256;
const MAX_LENGTH = 128 * 1024;

export type TerminalHost = Pick<RunHost, 'platform' | 'shell' | 'stat' | 'findTerminal' | 'terminalVar' | 'overlay' | 'writeTemp' | 'launch'>;

function checked(command: unknown): { argv: string[]; cwd: string } | { error: string } {
  const spec = typeof command === 'object' && command !== null ? (command as { argv?: unknown; cwd?: unknown }) : {};
  const { argv, cwd } = spec;
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > MAX_ARGS || !argv.every((word): word is string => typeof word === 'string' && !word.includes('\0')) || argv[0] === '')
    return { error: 'Нужна команда: список слов, первое - программа' };
  if (argv.reduce((sum, word) => sum + word.length, 0) > MAX_LENGTH) return { error: 'Команда слишком длинная для запуска в терминале' };
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0')) return { error: 'Нужен абсолютный каталог запуска' };
  return { argv: [...argv], cwd };
}

export function createTerminal(host: TerminalHost): Pick<Terminal, 'unavailable' | 'run'> {
  const find = async () => (host.platform === 'linux' ? await host.findTerminal(await ownTerminal(host, (await host.overlay?.()) ?? NO_OVERLAY)) : null);

  /** Всё, что мешает открыть окно, без записи на диск. */
  async function probe(): Promise<{ error: string } | { shell: string | undefined; terminal: Awaited<ReturnType<typeof find>> }> {
    if (host.platform !== 'darwin' && host.platform !== 'linux') return { error: 'Запуск в терминале есть на macOS и Linux' };
    const shell = await host.shell();
    const refusal = shellRefusal(shell);
    if (refusal !== null) return { error: refusal };
    const terminal = await find();
    if (host.platform === 'linux' && terminal === null) return { error: noTerminalMessage() };
    return { shell, terminal };
  }

  async function run(command: unknown): Promise<TerminalReply> {
    const spec = checked(command);
    if ('error' in spec) return spec;
    const ready = await probe();
    if ('error' in ready) return ready;
    try {
      if ((await host.stat(spec.cwd)).kind !== 'dir') return { error: `Каталог недоступен: ${spec.cwd}` };
      const envFile = await writeEnvFile(host, (await host.overlay?.()) ?? NO_OVERLAY);
      let launchFile: Awaited<ReturnType<TerminalHost['writeTemp']>> | undefined;
      let result: { error?: string };
      try {
        let plan: TerminalLaunch;
        if (host.platform === 'darwin') {
          launchFile = await host.writeTemp('launch.sh', macLaunchText(envFile?.file ?? '', spec.cwd, spec.argv));
          plan = macFileLaunch(launchFile.file);
        } else {
          plan = terminalLaunch('linux', ready.shell, spec.cwd, spec.argv, ready.terminal ?? undefined, envFile?.file ?? '');
        }
        result = 'error' in plan ? plan : await host.launch(plan.program, plan.args, spec.cwd);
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
    run,
  };
}
