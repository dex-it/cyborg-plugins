// Сравнение фильтра окна с текстом: части src/shared/search-pattern.ts и src/renderer/search-model.ts ai-cyborg, которыми пользуется окно «Расширения» (FR-14007).
// Копия, а не импорт из плагина `search`: плагин не берёт код чужого плагина.

export interface FilterOptions {
  /** Запрос - регулярное выражение, а не подстрока. */
  regex: boolean;
  caseSensitive: boolean;
}

export interface MatchRange {
  start: number;
  end: number;
}

export const MAX_PATTERN_LENGTH = 200;
export const MAX_QUERY_LENGTH = 500;

export type Matcher = { ok: true; match: (text: string) => MatchRange | null } | { ok: false; error: string };

/**
 * У RegExp JavaScript в окне нет таймаута, поэтому выражение с квантором над группой, внутри которой тоже квантор
 * (`(a+)+`, `(.*)*`, `(a|b*)+`), отклоняется: на нём движок уходит в экспоненциальный перебор и вешает окно.
 */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\d*\})/;

/** Запрос в пределе и без перевода строки и NUL. */
export function queryProblem(query: string, options: FilterOptions): string | null {
  if (!query.trim()) return 'Запрос пуст';
  if (/[\0\r\n]/.test(query)) return 'В запросе недопустим перевод строки';
  const limit = options.regex ? MAX_PATTERN_LENGTH : MAX_QUERY_LENGTH;
  if (query.length > limit) return `${options.regex ? 'Выражение' : 'Запрос'} длиннее ${limit} знаков`;
  return null;
}

/** Запрос разобран в сравнение с текстом; негодное выражение - причина строкой, исключения нет. */
export function compileMatcher(query: string, options: FilterOptions): Matcher {
  if (!options.regex) {
    const needle = options.caseSensitive ? query : query.toLocaleLowerCase();
    return {
      ok: true,
      match: (text) => {
        const at = (options.caseSensitive ? text : text.toLocaleLowerCase()).indexOf(needle);
        return at < 0 ? null : { start: at, end: at + needle.length };
      },
    };
  }
  if (query.length > MAX_PATTERN_LENGTH) return { ok: false, error: `Выражение длиннее ${MAX_PATTERN_LENGTH} знаков` };
  if (NESTED_QUANTIFIER.test(query)) return { ok: false, error: 'Выражение слишком сложное: квантор над группой с квантором' };
  let compiled: RegExp;
  try {
    compiled = new RegExp(query, options.caseSensitive ? '' : 'i');
  } catch (error) {
    return { ok: false, error: `Выражение не разобрано: ${(error as Error).message.replace(/^Invalid regular expression: /, '')}` };
  }
  return {
    ok: true,
    match: (text) => {
      const found = compiled.exec(text);
      return found ? { start: found.index, end: found.index + found[0].length } : null;
    },
  };
}
