import { firstLine, type CliResult } from './cli.ts';
import type { TrackerKind } from './refs.ts';

// Разбор ответов gh и glab для выборок MR (src/main/trackers.ts ai-cyborg: `interpret`, `splitJsonValues`, `MAX_TRACKED`). Правила без изменений.
// Пока список задач (M-13, следующий PR) не вынес их в общий модуль, они лежат здесь; когда вынесет, этот файл заменяется ссылкой на общий.

/** Сколько MR с сессией плагин запрашивает вне списка (FR-1015, FR-2014): больше аргумент отвергается. */
export const MAX_TRACKED = 200;

export type Fetched = { values: unknown[] } | { error?: string; note?: string };

export const enc = encodeURIComponent;

/** Несколько JSON-значений подряд (`--paginate` у gh и glab печатает страницы одну за другой). */
export function splitJsonValues(text: string): unknown[] {
  const values: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth < 0) throw new Error('лишняя закрывающая скобка');
      if (depth === 0) values.push(JSON.parse(text.slice(start, i + 1)));
    }
  }
  if (depth !== 0 || inString) throw new Error('обрезанный JSON');
  return values;
}

/** goneNote: пометка для HTTP 410; null - 410 такой же отказ, как прочие. */
export function interpret(kind: TrackerKind, res: CliResult, goneNote: string | null = 'задачи в репозитории отключены'): Fetched {
  const cli = kind === 'github' ? 'gh' : 'glab';
  if (res.missing) return { error: `${cli} не установлен` };
  if (res.failure === 'timeout') return { error: 'трекер не ответил за 120 с' };
  if (res.failure === 'overflow') return { error: 'ответ больше 64 МБ' };
  if (kind === 'github' && res.code === 4) return { error: 'gh не залогинен' };
  // glab api выходит с кодом 0 и при HTTP-ошибке: отказ виден по stderr.
  const http = /HTTP (\d{3})/.exec(res.stderr);
  const httpStatus = http ? Number(http[1]) : 0;
  if (httpStatus === 410 && goneNote !== null) return { note: goneNote };
  if (res.code !== 0 || httpStatus >= 400) return { error: firstLine(res.stderr) || `${cli} завершился с кодом ${String(res.code)}` };
  let parsed: unknown[];
  try {
    parsed = splitJsonValues(res.stdout);
  } catch {
    return { error: 'ответ трекера не разобран' };
  }
  const first = parsed[0];
  if (kind === 'gitlab' && typeof first === 'object' && first !== null && !Array.isArray(first)) {
    const { message, iid } = first as { message?: unknown; iid?: unknown };
    if (message !== undefined && iid === undefined) return { error: firstLine(String(message)) };
  }
  return { values: parsed.flat() };
}
