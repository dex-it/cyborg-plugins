import type { RunApprovals } from './run-approvals.ts';
import { CONTROL, envFileText, envNames, HEAD_BYTES, INTERPRETERS, NO_OVERLAY, parseShebang, terminalLaunch, TERMINALS, type CommandWarning, type EnvOverlay, type RunWarning } from './run-text.ts';

// Запуск файла из просмотра (фича 18): что запускать, спросить человека, запомнить одобрение, открыть окно системного терминала.
// Интерфейс присылает только путь; команда, хэш и эмулятор определяются здесь (FR-18009). Основа - `createRunHandlers` ai-cyborg (`src/main/run-file.ts`).

/** Что запуску нужно от ОС: шлюз ядра в плагине, подставное в тестах. */
export interface RunHost {
  readonly platform: string;
  /** Оболочка входа человека (`SHELL`); не задана - `undefined`. */
  shell(): Promise<string | undefined>;
  /** Настоящий путь файла внутри `workspace`; вне него, нет файла и не путь - исключение. */
  realpath(file: unknown): Promise<string>;
  stat(real: string): Promise<{ kind: 'file' | 'dir' | 'other'; size: number }>;
  /** Начало файла: текст до `max` байт и сколько байт он покрывает. */
  head(real: string, max: number): Promise<{ text: string; bytes: number }>;
  /** Есть ли у файла бит исполнения для пользователя. */
  executable(real: string): Promise<boolean>;
  /** SHA-256 содержимого (байтов), строчными шестнадцатеричными; не прочитан - исключение с причиной. */
  hash(real: string): Promise<string>;
  /** Первый из эмуляторов `TERMINALS` (названный `TERMINAL` - раньше прочих), который есть в системе; `target` - настоящая программа за `x-terminal-emulator`. */
  findTerminal(own?: string): Promise<{ name: string; target?: string } | null>;
  /** Значение `TERMINAL` самого приложения. */
  terminalVar?(): Promise<string | undefined>;
  /** Управляемое окружение на сейчас; нет поставщика - не задан. */
  overlay?(): Promise<EnvOverlay>;
  writeTemp(name: 'env.sh' | 'launch.sh', text: string): Promise<TempFile>;
  /** Запускает программу из манифеста; `{ error }` - не запустилась. */
  launch(program: string, args: readonly string[], cwd: string): Promise<{ error?: string }>;
  /** Вопрос «Запустить?»: `true` только по кнопке «Запустить»; отмена, Escape и выгрузка - `false`. */
  confirm(warning: RunWarning): Promise<boolean>;
  /** Вопрос о запуске по просьбе другого плагина (`cyborg.terminal`): `true` только по кнопке «Запустить». */
  confirmCommand(warning: CommandWarning): Promise<boolean>;
}

export type RunReply = { ok: true } | { cancelled: true } | { error: string };

/** Временный файл в личном каталоге (0600 в каталоге 0700); значения в него идут вводом, а не аргументом. */
export interface TempFile {
  readonly file: string;
  remove(): Promise<void>;
}

const sameCommand = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Команда запуска файла (физический путь) либо `null`: бит исполнения, затем shebang, затем расширение из таблицы. */
export async function runnableOf(host: Pick<RunHost, 'stat' | 'head' | 'executable'>, real: string): Promise<string[] | null> {
  try {
    const stat = await host.stat(real);
    if (stat.kind !== 'file' || CONTROL.test(real)) return null;
    if (await host.executable(real)) return [real];
    const head = await host.head(real, Math.min(stat.size, HEAD_BYTES));
    if (head.text.startsWith('#!')) {
      const shebang = parseShebang(head.text, head.bytes, stat.size);
      return shebang ? [...shebang, real] : null;
    }
    const dot = real.lastIndexOf('.');
    const interpreter = dot > real.lastIndexOf('/') ? INTERPRETERS[real.slice(dot).toLowerCase()] : undefined;
    return interpreter ? [interpreter, real] : null;
  } catch {
    return null;
  }
}

/** `TERMINAL` с учётом управляемого окружения: выбранное значение старше унаследованного, снятое не берётся (FR-21005). */
export async function ownTerminal(host: Pick<RunHost, 'terminalVar'>, overlay: EnvOverlay): Promise<string | undefined> {
  return overlay.unset.includes('TERMINAL') ? undefined : (overlay.set['TERMINAL'] ?? (await host.terminalVar?.()));
}

/** Файл управляемого окружения для sh терминала; без управляемых переменных файла нет. */
export async function writeEnvFile(host: Pick<RunHost, 'writeTemp'>, overlay: EnvOverlay): Promise<TempFile | null> {
  const text = envFileText(overlay);
  return text ? host.writeTemp('env.sh', text) : null;
}

export function createRunner(host: RunHost) {
  const supported = host.platform === 'darwin' || host.platform === 'linux';
  const busy = new Set<string>();
  const dirOf = (real: string): string => real.slice(0, real.lastIndexOf('/')) || '/';

  /** `asked` - запуск по `runFile` контракта (кто просит, неизвестно): вопрос задаётся каждый раз, одобрения не читаются и не пишутся. */
  async function run(file: unknown, approvals: RunApprovals, asked = false): Promise<RunReply> {
    const real = await host.realpath(file);
    if (!supported) return { error: 'Запуск в терминале есть на macOS и Linux' };
    if (busy.has(real)) return { cancelled: true };
    busy.add(real);
    try {
      const command = await runnableOf(host, real);
      if (command === null) return { error: `Файл больше не запускается: ${real}` };
      const dir = dirOf(real);
      // Всё, что мешает запуску, называется до предупреждения (FR-18008): оболочка, эмулятор, путь.
      const live = (await host.overlay?.()) ?? NO_OVERLAY;
      const overlay: EnvOverlay = { set: { ...live.set }, unset: [...live.unset] };
      const terminal = host.platform === 'linux' ? await host.findTerminal(await ownTerminal(host, overlay)) : null;
      const shell = await host.shell();
      const plan = terminalLaunch(host.platform, shell, dir, command, terminal ?? undefined);
      if ('error' in plan) return plan;
      let h1: string;
      try {
        h1 = await host.hash(real);
      } catch (error) {
        return { error: `Файл не прочитан: ${error instanceof Error ? error.message : String(error)}` };
      }
      const prev = asked ? undefined : await approvals.get(real);
      if (asked || prev?.sha256 !== h1 || !sameCommand(prev.command, command)) {
        const approved = asked ? await host.confirmCommand({ argv: command, cwd: dir, ...envNames(overlay) }) : await host.confirm({ file: real, dir, command, changed: prev !== undefined });
        if (approved !== true) return { cancelled: true };
        // Пока человек решал, файл мог измениться: сверка после ответа и до запуска. Одобрение записывается только после неё.
        let same = false;
        try {
          const real2 = await host.realpath(file);
          const command2 = await runnableOf(host, real2);
          const h2 = await host.hash(real2);
          same = real2 === real && command2 !== null && sameCommand(command, command2) && h2 === h1;
        } catch {
          same = false;
        }
        if (!same) return { error: 'Файл изменился, пока вы решали: запуск отменён' };
        if (!asked) await approvals.set(real, { sha256: h1, command });
      }
      // Файл окружения пишется после одобрения и берёт значения на сейчас: отказ человека ничего на диске не оставляет.
      // По просьбе плагина - ровно тот набор, имена которого человек видел.
      const envFile = await writeEnvFile(host, asked ? overlay : ((await host.overlay?.()) ?? NO_OVERLAY));
      const final = envFile ? terminalLaunch(host.platform, shell, dir, command, terminal ?? undefined, envFile.file) : plan;
      const result = 'error' in final ? final : await host.launch(final.program, final.args, dir).catch(async (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
      if (result.error) await envFile?.remove();
      return result.error ? { error: result.error } : { ok: true };
    } finally {
      busy.delete(real);
    }
  }

  return {
    /** Только boolean: команду и хэш интерфейс не получает. */
    async runnable(file: unknown): Promise<boolean> {
      const real = await host.realpath(file);
      return supported && (await runnableOf(host, real)) !== null;
    },
    run,
  };
}

export { TERMINALS };
