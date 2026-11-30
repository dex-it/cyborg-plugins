import { isHeavyPattern, patternOf, type MatchRange, type SearchRequest } from './pattern.ts';

/** Время на сравнение всех строк изменений с выражением. */
export const MATCH_TIMEOUT_MS = 2_000;

/**
 * Граница совпадения для подсветки: git её не отдаёт, находим тем же запросом в самой строке. Не нашлось - подсветки нет
 * (перенос `locate` из git-search.ts ai-cyborg).
 */
export function locate(text: string, { query, options }: SearchRequest): MatchRange | null {
  try {
    const pattern = patternOf(query, options);
    if (!pattern) {
      const at = (options.caseSensitive ? text : text.toLocaleLowerCase()).indexOf(options.caseSensitive ? query : query.toLocaleLowerCase());
      return at < 0 ? null : { start: at, end: at + query.length };
    }
    const found = new RegExp(pattern.source, pattern.flags).exec(text);
    return found ? { start: found.index, end: found.index + found[0].length } : null;
  } catch {
    return null;
  }
}

/**
 * Сравнение строк с запросом (перенос `matchLines` из git-search.ts ai-cyborg). Подстрока ищется `indexOf`.
 * Выражение: у `RegExp` JavaScript своего таймаута нет, а `node:vm`, которым ai-cyborg его прерывал, плагину запрещён, поэтому защита другая:
 * выражение с квантором над группой с квантором (`(a+)+`) отклоняется до первого разбора, а время на все строки ограничено 2 с и проверяется между строками.
 * Строка, на которой движок уходит в перебор без вложенных кванторов (`(a|aa)+$`), прервана быть не может: остаётся сторож хоста ядра (он перезапускает хост, не выключая окно).
 */
export function matchLines(texts: string[], request: SearchRequest, limit: number, now: () => number = Date.now): { ranges: (MatchRange | null)[]; error?: string } {
  const { query, options } = request;
  const pattern = patternOf(query, options);
  const ranges: (MatchRange | null)[] = new Array(texts.length).fill(null);
  if (!pattern) {
    const needle = options.caseSensitive ? query : query.toLocaleLowerCase();
    let found = 0;
    for (let i = 0; i < texts.length && found <= limit; i++) {
      const text = texts[i] ?? '';
      const at = (options.caseSensitive ? text : text.toLocaleLowerCase()).indexOf(needle);
      if (at >= 0) {
        ranges[i] = { start: at, end: at + needle.length };
        found++;
      }
    }
    return { ranges };
  }
  if (options.regex && isHeavyPattern(query)) return { ranges, error: 'Выражение слишком тяжёлое: квантор над группой с квантором' };
  let re: RegExp;
  try {
    re = new RegExp(pattern.source, pattern.flags);
  } catch (error) {
    return { ranges, error: `Выражение не разобрано: ${(error as Error).message.replace(/^Invalid regular expression: /, '')}` };
  }
  const started = now();
  let found = 0;
  for (let i = 0; i < texts.length && found <= limit; i++) {
    if (now() - started > MATCH_TIMEOUT_MS) return { ranges: new Array(texts.length).fill(null), error: `Выражение слишком тяжёлое: не уложилось в ${MATCH_TIMEOUT_MS / 1000} с` };
    const m = re.exec(texts[i] ?? '');
    if (m) {
      ranges[i] = { start: m.index, end: m.index + m[0].length };
      found++;
    }
  }
  return { ranges };
}
