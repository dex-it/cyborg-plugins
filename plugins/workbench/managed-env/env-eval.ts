// Вычисление выражения: порт src/main/env-eval.ts ai-cyborg (0406ec7) на `ctx.os.process.run`. Значение - stdout `/bin/sh -c <команда>`; в аргументах только текст команды.
// Владелец слоя получает от ядра всё окружение приложения; управляемые значения поверх него уходят оболочке в stdin (не в аргументы), потому что до конца стартового
// вычисления слой ядру ещё не отдан. Срок, предел вывода и отмену (с группой процессов) держит ядро.
import type { PluginOs } from '@cyborg-harness/contracts';
import { byteLength } from './env-vars.ts';

export type EvalFailure = 'exit' | 'empty' | 'nul' | 'overflow' | 'timeout' | 'cancelled' | 'spawn';
export type EvalResult = { ok: true; value: string } | { ok: false; reason: EvalFailure; stderr: string };

export const SHELL = '/bin/sh';
export const EVAL_TIMEOUT_MS = 60_000;
export const EVAL_MAX_BYTES = 64 * 1024;
const STDERR_TAIL = 4096;
/** Предел захвата ядром: больше предела значения, чтобы многословный stderr не выглядел переполнением вывода. */
const CAPTURE_BYTES = 1024 * 1024;
const LOGIN_PATH_TIMEOUT_MS = 10_000;
/**
 * Перед командой: управляемое из stdin, дальше stdin пуст; выражение идёт из домашнего каталога (`cwd` вызова ядро проверяет по областям плагина, а права на весь
 * домашний каталог плагину не нужны).
 */
const PRELUDE = 'eval "$(cat)"\nexec </dev/null\ncd "${HOME:-/}" 2>/dev/null\n';

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** Управляемое окружение командами оболочки. PATH не берётся: выражению нужен PATH логин-оболочки. `command` не даёт отказу (readonly UID) оборвать скрипт. */
export function exportScript(overlay: { set: ReadonlyMap<string, string>; unset: ReadonlySet<string> }): string {
  const lines: string[] = [];
  for (const name of overlay.unset) if (name !== 'PATH') lines.push(`command unset ${name}`);
  for (const [name, value] of overlay.set) if (name !== 'PATH') lines.push(`command export ${name}=${quote(value)}`);
  return lines.join('\n');
}

/** PATH логин-оболочки (nvm, ~/.local/bin): тем же скриптом, что проверка хоста у remote-sessions; команда идёт в stdin, потому что tcsh не принимает -l вместе с -c. */
export const LOGIN_PATH = `P=$(printf 'printenv PATH\\n' | "\${SHELL:-/bin/sh}" -l 2>/dev/null | grep '^/' | tail -n 1)
[ -n "$P" ] && PATH=$P
export PATH
`;

export type Run = NonNullable<PluginOs['process']>['run'];

export interface EvalOptions {
  run: Run;
  /** Управляемое окружение поверх окружения приложения. */
  overlay?: { set: ReadonlyMap<string, string>; unset: ReadonlySet<string> };
  /** Собственные значения вызова сверх PATH: только имена из правила `process`. */
  env?: Record<string, string>;
  path: string;
  signal: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

/** Значение - stdout без одного завершающего перевода строки. */
export async function evaluate(command: string, o: EvalOptions): Promise<EvalResult> {
  const timeoutMs = o.timeoutMs ?? EVAL_TIMEOUT_MS;
  const maxBytes = o.maxBytes ?? EVAL_MAX_BYTES;
  const cancelled: EvalResult = { ok: false, reason: 'cancelled', stderr: '' };
  if (o.signal.aborted) return cancelled;
  const started = Date.now();
  let res;
  try {
    res = await o.run(SHELL, ['-c', `${PRELUDE}${command}`], { input: o.overlay ? exportScript(o.overlay) : '', env: { ...o.env, PATH: o.path }, timeoutMs, maxOutputBytes: Math.max(CAPTURE_BYTES, maxBytes + 1), signal: o.signal });
  } catch (error) {
    return o.signal.aborted ? cancelled : { ok: false, reason: 'spawn', stderr: error instanceof Error ? error.message : String(error) };
  }
  if (o.signal.aborted) return cancelled;
  const stderr = res.stderr.slice(-STDERR_TAIL);
  const fail = (reason: EvalFailure): EvalResult => ({ ok: false, reason, stderr });
  if (res.truncated || byteLength(res.stdout) > maxBytes) return fail('overflow');
  if (res.signal !== null && Date.now() - started >= timeoutMs) return fail('timeout');
  if (res.code !== 0) return fail('exit');
  let text = res.stdout;
  if (text.includes('\0')) return fail('nul');
  text = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
  return text ? { ok: true, value: text } : fail('empty');
}

/** Неудача - унаследованный PATH. */
export async function loginPath(run: Run, shell: string, fallback: string): Promise<string> {
  const result = await evaluate(`${LOGIN_PATH}printf %s "$PATH"`, { run, env: shell ? { SHELL: shell } : {}, path: fallback, signal: new AbortController().signal, timeoutMs: LOGIN_PATH_TIMEOUT_MS });
  return result.ok ? result.value : fallback;
}
