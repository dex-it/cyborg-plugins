import type { RunApprovals } from './run-approvals.ts';
import { CONTROL, HEAD_BYTES, INTERPRETERS, parseShebang, terminalLaunch, TERMINALS, type RunWarning } from './run-text.ts';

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
  /** Первый из эмуляторов `TERMINALS`, который есть в системе; `target` - настоящая программа за `x-terminal-emulator`. */
  findTerminal(): Promise<{ name: string; target?: string } | null>;
  /** Запускает программу из манифеста; `{ error }` - не запустилась. */
  launch(program: string, args: readonly string[], cwd: string): Promise<{ error?: string }>;
  /** Вопрос «Запустить?»: `true` только по кнопке «Запустить»; отмена, Escape и выгрузка - `false`. */
  confirm(warning: RunWarning): Promise<boolean>;
}

export type RunReply = { ok: true } | { cancelled: true } | { error: string };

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

export function createRunner(host: RunHost) {
  const supported = host.platform === 'darwin' || host.platform === 'linux';
  const busy = new Set<string>();
  const dirOf = (real: string): string => real.slice(0, real.lastIndexOf('/')) || '/';

  async function run(file: unknown, approvals: RunApprovals): Promise<RunReply> {
    const real = await host.realpath(file);
    if (!supported) return { error: 'Запуск в терминале есть на macOS и Linux' };
    if (busy.has(real)) return { cancelled: true };
    busy.add(real);
    try {
      const command = await runnableOf(host, real);
      if (command === null) return { error: `Файл больше не запускается: ${real}` };
      const dir = dirOf(real);
      // Всё, что мешает запуску, называется до предупреждения (FR-18008): оболочка, эмулятор, путь.
      const terminal = host.platform === 'linux' ? await host.findTerminal() : null;
      const plan = terminalLaunch(host.platform, await host.shell(), dir, command, terminal ?? undefined);
      if ('error' in plan) return plan;
      let h1: string;
      try {
        h1 = await host.hash(real);
      } catch (error) {
        return { error: `Файл не прочитан: ${error instanceof Error ? error.message : String(error)}` };
      }
      const prev = await approvals.get(real);
      if (prev?.sha256 !== h1 || !sameCommand(prev.command, command)) {
        if (!(await host.confirm({ file: real, dir, command, changed: prev !== undefined }))) return { cancelled: true };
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
        await approvals.set(real, { sha256: h1, command });
      }
      const result = await host.launch(plan.program, plan.args, dir);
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
