import type { ProcessOptions, ProcessResult } from '@cyborg-harness/contracts';
import { Cancelled, type Pool } from './pool.ts';

// Запуск gh и glab. Каждый вызов - один процесс без оболочки через `ctx.os.process.run`: права, закреплённые аргументы, срок, предел вывода и убийство группы процессов у ядра,
// очередь на 6 мест и отмена - у плагина. Токен gh и glab берут из своей конфигурации; плагин его не читает (NFR-1001).

export interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly missing: boolean;
  readonly failure?: 'timeout' | 'overflow' | 'cancelled';
}

export type CliName = 'gh' | 'glab';
export type CliRunner = (cmd: CliName, args: readonly string[], signal?: AbortSignal) => Promise<CliResult>;
/** Тот же раннер для `jira` (M-15): пул, срок, предел вывода и отмена общие; `jira` - отдельный тип, чтобы подставным gh и glab не знать о Jira. */
export type JiraCliRunner = (cmd: 'jira', args: readonly string[], signal?: AbortSignal) => Promise<CliResult>;
export type ProcessRun = (program: string, args: readonly string[], options?: ProcessOptions) => Promise<ProcessResult>;

/** Предел одного вызова gh/glab (NFR-1003): время ожидания и размер ответа. 64 МиБ - тот же потолок, что у ядра и у ai-cyborg; перелёт ядро отдаёт признаком `truncated`, а не оборванным JSON. */
export const CLI_LIMITS = { timeoutMs: 120_000, maxBuffer: 64 * 1024 * 1024 };

/** Переменные, которые правило `process` манифеста пропускает программе: без запросов ввода и без цвета. */
export const CLI_ENV = { GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } as const;

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

export function firstLine(text: string): string {
  const line = text.replace(ANSI, '').split('\n').map((l) => l.trim()).find((l) => l) ?? '';
  return line.slice(0, 300);
}

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

/**
 * Раннер поверх `process.run`. cwd - каталог вне репозиториев (glab не выводит хост из текущего); отказы ядра и срока переводятся в состояния результата,
 * а не в исключения: нет программы - `missing`, срок - `timeout`, вывод сверх предела - `overflow`, отмена - `cancelled`.
 */
export function createCliRunner(run: ProcessRun, options: { cwd: string; pool: Pool; limits?: typeof CLI_LIMITS }): CliRunner & JiraCliRunner {
  const limits = options.limits ?? CLI_LIMITS;
  return async (cmd: CliName | 'jira', args: readonly string[], signal?: AbortSignal): Promise<CliResult> => {
    let res: ProcessResult;
    try {
      res = await options.pool.run(() => run(cmd, args, { cwd: options.cwd, env: CLI_ENV, timeoutMs: limits.timeoutMs, maxOutputBytes: limits.maxBuffer, ...(signal && { signal }) }), signal);
    } catch (error) {
      if (error instanceof Cancelled || codeOf(error) === 'Cancelled') return { code: null, stdout: '', stderr: '', missing: false, failure: 'cancelled' };
      if (codeOf(error) === 'NotFound') return { code: null, stdout: '', stderr: '', missing: true };
      // Отказ права или негодные аргументы: правило манифеста не пустило запуск. Причина - в тексте, чтобы источник показал её, а не «завершился с кодом null».
      return { code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), missing: false };
    }
    if (signal?.aborted) return { code: null, stdout: '', stderr: '', missing: false, failure: 'cancelled' };
    if (res.truncated) return { code: res.code, stdout: res.stdout, stderr: res.stderr, missing: false, failure: 'overflow' };
    if (res.signal !== null) return { code: null, stdout: res.stdout, stderr: res.stderr, missing: false, failure: 'timeout' };
    return { code: res.code, stdout: res.stdout, stderr: res.stderr, missing: false };
  };
}

// ---------- проверка входа ----------

export type AuthState =
  | { state: 'logged-in'; user: string }
  | { state: 'logged-out' }
  | { state: 'missing' }
  | { state: 'error'; message: string };

export interface HostAuth {
  host: string;
  auth: AuthState;
}

export interface TrackersStatus {
  github: AuthState;
  gitlab: AuthState | { state: 'hosts'; hosts: HostAuth[] };
}

/** Текст `glab auth status` (он пишет в stderr и выходит с кодом 0): блок на хост, заголовок - хост в колонке 0. */
export function parseGlabStatus(text: string): HostAuth[] {
  const blocks: { host: string; lines: string[] }[] = [];
  for (const line of text.replace(ANSI, '').split('\n')) {
    if (/^\S+$/.test(line)) blocks.push({ host: line, lines: [] });
    else if (blocks.length && line.trim()) blocks[blocks.length - 1]?.lines.push(line.trim());
  }
  return blocks.map(({ host, lines }): HostAuth => {
    for (const line of lines) {
      const login = /Logged in to \S+ as (\S+)/.exec(line);
      if (login) return { host, auth: { state: 'logged-in', user: login[1] ?? '' } };
    }
    if (lines.some((l) => /\b401\b|No token provided|not authenticated/i.test(l))) return { host, auth: { state: 'logged-out' } };
    const failed = lines.find((l) => /^x /.test(l) && /api call failed/.test(l));
    if (failed) return { host, auth: { state: 'error', message: failed.slice(2, 302) } };
    return { host, auth: { state: 'error', message: 'не удалось разобрать вывод glab auth status' } };
  });
}
