import type { AskDialog, PluginContext } from '@cyborg-harness/contracts';
import type {} from '@cyborg-plugins/contracts';
import type { RunHost, TempFile } from './run-file.ts';
import { commandText, NO_OVERLAY, terminalOrder, TERMINALS, warningText, type CommandWarning, type EnvOverlay, type RunWarning } from './run-text.ts';
import { cleanPath } from './text.ts';

// Привязка запуска файла к шлюзу ядра. Программы, которые плагин вправе запускать, названы в манифесте; здесь - постоянные тексты их скриптов (тест сверяет их с манифестом).
// Имя файла и эмулятора доходят до `sh` только позиционным аргументом ($1): текст скрипта от них не зависит.

/** Настоящий путь программы по имени (за `x-terminal-emulator` - её цель). Имя, найденное по относительному каталогу PATH, не годится: как и в ai-cyborg, такие каталоги пропускаются. */
export const WHICH_SCRIPT = 'p=$(command -v -- "$1") || exit 1; case "$p" in /*) ;; *) exit 1 ;; esac; readlink -f -- "$p" 2>/dev/null || printf "%s\\n" "$p"';
/** Бит исполнения: код выхода 0 - есть. */
export const EXEC_SCRIPT = 'test -x "$1"';
/** SHA-256 содержимого файла: `sha256sum` (Linux), иначе `shasum -a 256` (macOS). Хэш считает программа ОС по байтам: шлюз ядра отдаёт файл только текстом, а двоичные файлы с разным содержимым дали бы один текст. */
export const HASH_SCRIPT = 'sha256sum -- "$1" 2>/dev/null || shasum -a 256 -- "$1"';
export const WHICH_TAG = 'cyborg-which';
export const EXEC_TAG = 'cyborg-exec';
export const HASH_TAG = 'cyborg-hash';
/** Временный файл `$2` в новом каталоге под `$1`: права 0700 и 0600, содержимое - со стандартного ввода (в нём значения переменных, в аргументах им не место). */
export const TEMP_SCRIPT = 'umask 077; mkdir -p -- "$1" && d=$(mktemp -d "$1/run-XXXXXXXX") && cat > "$d/$2" && printf "%s\\n" "$d/$2"';
export const TEMP_TAG = 'cyborg-temp';
/**
 * Окно эмулятора Linux (FR-18006): `setsid` даёт эмулятору свою сессию, поэтому выгрузка плагина и выход приложения, гасящие группу этого `sh`, окно не закрывают.
 * `$1` - только эмулятор из перечня. Ввода и вывода ядра эмулятор не держит; stderr идёт в уже удалённый файл и возвращается при ошибке старта.
 * `setsid` стоит на переднем плане: фоновой команде `sh` отключил бы Ctrl-C.
 */
export const LAUNCH_SCRIPT = [
  `case $1 in ${TERMINALS.join('|')}) ;; *) echo "Эмулятор не из перечня: $1" >&2; exit 64 ;; esac`,
  'e=$(mktemp) || exit 1',
  'exec 3>"$e" 4<"$e"',
  'rm -f -- "$e"',
  'setsid "$@" </dev/null >/dev/null 2>&3 3>&- 4<&-',
  'c=$?',
  '[ "$c" -eq 0 ] || head -n 5 <&4 >&2',
  'exit "$c"',
].join('\n');
export const LAUNCH_TAG = 'cyborg-term';
/** Подкаталог временного каталога плагина для файлов запуска. */
export const TEMP_DIR = 'run-env';
/** Сколько живёт временный файл, который не убрал сам скрипт запуска. */
export const TEMP_TTL_MS = 60_000;

/** Переменные показа, без которых эмулятор терминала не откроет окно: базовое окружение шлюза их не передаёт. */
export const DISPLAY_VARS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

/** Сколько ждём, не завершился ли эмулятор сразу ошибкой: окно терминала живёт, пока человек его не закроет. */
export const LAUNCH_GRACE_MS = 1500;

const MAX_DIALOG_TEXT = 4000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const firstLine = (text: string): string => text.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';

/** Остатки убитого приложения: каталоги старше срока. Свежие могут принадлежать соседнему окну с тем же `userData`. */
export async function sweepTemp(ctx: PluginContext, now: number = Date.now()): Promise<void> {
  const base = `${ctx.os.paths.temp}/${TEMP_DIR}`;
  const entries = await ctx.os.fs.list(base).catch(() => []);
  for (const entry of entries) {
    const dir = `${base}/${entry.name}`;
    const stat = await ctx.os.fs.stat(dir).catch(() => undefined);
    if (stat !== undefined && now - stat.mtimeMs > TEMP_TTL_MS) await ctx.os.fs.remove(dir).catch(() => undefined);
  }
}

/** Сколько ждать стартового вычисления управляемого окружения: как у ядра (rc.11). */
const ENV_WAIT_MS = 5 * 60_000;

/** Снимок `cyborg.env` для файла окружения запуска (FR-21005): неполный при старте не берётся; поставщика нет - пусто. */
export async function managedOverlay(ctx: PluginContext, step = 250): Promise<EnvOverlay> {
  const provider = ctx.contracts.get('cyborg.env', 1);
  if (provider === undefined) return NO_OVERLAY;
  let snapshot = await provider.snapshot();
  for (let waited = 0; snapshot.starting && waited < ENV_WAIT_MS; waited += step) {
    await new Promise((resolve) => setTimeout(resolve, step));
    snapshot = await provider.snapshot();
  }
  return { set: snapshot.set, unset: [...snapshot.unset] };
}

export function hostOf(ctx: PluginContext, platform: string = process.platform): RunHost {
  const { fs, process: proc, env } = ctx.os;
  if (proc === undefined) throw new Error('нет права process: запуск файла недоступен');
  const sh = (script: string, tag: string, arg: string, timeoutMs = 20_000) => proc.run('sh', ['-c', script, tag, arg], { timeoutMs });

  // Свои временные файлы: убираются сроком и выгрузкой плагина.
  const own = new Set<string>();
  let hooked = false;
  const drop = async (dir: string): Promise<void> => {
    own.delete(dir);
    await fs.remove(dir).catch(() => undefined);
  };
  const hook = (): void => {
    if (hooked) return;
    hooked = true;
    ctx.subscriptions.add({ dispose: () => void [...own].forEach((dir) => void drop(dir)) });
  };

  return {
    platform,
    async shell() {
      return (await env?.get('SHELL')) || undefined;
    },
    async realpath(file) {
      return fs.realpath(cleanPath(file, 'viewer.run'));
    },
    async stat(real) {
      const s = await fs.stat(real);
      return { kind: s.kind, size: s.size };
    },
    async head(real, max) {
      const slice = await fs.readSlice(real, 0, Math.max(4, max));
      return { text: slice.text, bytes: slice.bytes };
    },
    async executable(real) {
      return (await sh(EXEC_SCRIPT, EXEC_TAG, real)).code === 0;
    },
    async hash(real) {
      // Без срока (FR-18004): предел по времени отказывал бы в запуске большому файлу.
      const r = await proc.run('sh', ['-c', HASH_SCRIPT, HASH_TAG, real]);
      const hex = /^\\?([0-9a-f]{64})\b/.exec(r.stdout.trim());
      if (r.code !== 0 || hex === null) throw new Error(firstLine(r.stderr) || `не удалось посчитать хэш (код ${String(r.code)})`);
      return hex[1] as string;
    },
    async overlay() {
      return managedOverlay(ctx);
    },
    async terminalVar() {
      return (await env?.get('TERMINAL')) || undefined;
    },
    async writeTemp(name, text): Promise<TempFile> {
      const r = await proc.run('sh', ['-c', TEMP_SCRIPT, TEMP_TAG, `${ctx.os.paths.temp}/${TEMP_DIR}`, name], { input: text, timeoutMs: 20_000 });
      const file = firstLine(r.stdout);
      if (r.code !== 0 || !file.endsWith(`/${name}`)) throw new Error(`Не удалось записать временный файл запуска: ${firstLine(r.stderr) || `код ${String(r.code)}`}`);
      const dir = file.slice(0, file.lastIndexOf('/'));
      hook();
      own.add(dir);
      setTimeout(() => void drop(dir), TEMP_TTL_MS).unref?.();
      return { file, remove: () => drop(dir) };
    },
    async findTerminal(chosen) {
      for (const name of terminalOrder(chosen)) {
        const r = await sh(WHICH_SCRIPT, WHICH_TAG, name, 5000).catch(() => undefined);
        if (r?.code !== 0 || r.stdout.trim() === '') continue;
        const real = firstLine(r.stdout);
        return { name, target: real.slice(real.lastIndexOf('/') + 1) };
      }
      return null;
    },
    async launch(program, args, cwd) {
      if (platform === 'darwin') {
        // osascript живёт, пока Terminal не принял команду; отказ в разрешении на управление Terminal приходит в stderr.
        const r = await proc.run(program, args, { cwd, timeoutMs: 120_000 }).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
        if (r instanceof Error) return { error: r.message };
        return r.code === 0 ? {} : { error: firstLine(r.stderr) || `osascript завершился с кодом ${String(r.code)}` };
      }
      const shown: Record<string, string> = {};
      for (const name of DISPLAY_VARS) {
        const value = await env?.get(name);
        if (value) shown[name] = value;
      }
      // Эмулятор остаётся жить, пока открыто окно: ждём только ошибку запуска, а не конец работы.
      const done = proc.run('sh', ['-c', LAUNCH_SCRIPT, LAUNCH_TAG, program, ...args], { cwd, env: shown }).then(
        (r) => ({ r }),
        (e: unknown) => ({ e: e instanceof Error ? e.message : String(e) }),
      );
      const early = await Promise.race([done, sleep(LAUNCH_GRACE_MS).then(() => null)]);
      if (early === null) return {};
      if ('e' in early) return { error: early.e };
      return early.r.code === 0 ? {} : { error: firstLine(early.r.stderr) || `${program} завершился с кодом ${String(early.r.code)}` };
    },
    async confirmCommand(warning: CommandWarning) {
      return ask(commandText(warning));
    },
    async confirm(warning: RunWarning) {
      return ask(warningText(warning));
    },
  };

  /** Вопрос «Запустить?»; окна нет - `show` отклоняется или отвечает ничем, и запуска нет. */
  async function ask({ message, detail }: { message: string; detail: string }): Promise<boolean> {
    // Окно ядра держит до 4000 символов: обрезанный текст скрыл бы часть команды, а человек одобряет именно её - в таком случае запуска нет.
    if (detail.length > MAX_DIALOG_TEXT) throw new Error('Путь или команда слишком длинные, чтобы показать их целиком в окне подтверждения: запуск отменён');
    const spec: AskDialog = {
      kind: 'ask',
      title: message,
      message: detail,
      // Первой стоит «Отмена»: она же ответ по Escape (`undefined`), единственный путь к запуску - «Запустить».
      buttons: [
        { id: 'cancel', label: 'Отмена' },
        { id: 'run', label: 'Запустить' },
      ],
    };
    return (await ctx.dialogs.show(spec)) === 'run';
  }
}

/** Окно «Файл не запущен» с причиной (FR-18008). */
export async function showNotRun(ctx: PluginContext, reason: string): Promise<void> {
  await ctx.dialogs.show({ kind: 'ask', title: 'Файл не запущен', message: reason.slice(0, MAX_DIALOG_TEXT), buttons: [{ id: 'ok', label: 'Закрыть' }] }).catch(() => undefined);
}
