// Сравнение замеров приложения на ядре с базой ai-cyborg: таблица «база - после - допуск», allowlist и контроль линейности вывода.
// Формат замеров - тот же, что пишет scripts/bench.mjs ai-cyborg: `summary` с медианой по каждой метрике.

export interface Measurement {
  readonly environment: Readonly<Record<string, unknown>>;
  readonly summary: Readonly<Record<string, { readonly n: number; readonly min: number; readonly median: number; readonly max: number }>>;
  readonly failures: readonly string[];
}

export interface MetricBudget {
  readonly name: string;
  /** Справочная строка: допуска нет. */
  readonly info?: boolean;
  /** Абсолютный предел вместо «база плюс допуск». */
  readonly max?: number;
  readonly note?: string;
}

export interface Budgets {
  readonly base: string;
  readonly tolerance: number;
  readonly metrics: readonly MetricBudget[];
  readonly linear: { readonly metric: string; readonly sizes: readonly number[]; readonly maxPerLineGrowth: number };
}

/** Принятое расхождение: без причины и решения владельца записи не бывает. */
export interface Allowed {
  readonly metric: string;
  readonly reason: string;
  readonly decision: string;
}

export type Status = 'в допуске' | 'выше допуска' | 'расхождение принято' | 'нет базы' | 'не измерено' | 'справочно';

export interface Row {
  readonly name: string;
  readonly base: number | null;
  readonly after: number | null;
  readonly limit: number | null;
  readonly status: Status;
  readonly note: string;
}

export function checkAllowlist(raw: unknown, budgets: Budgets): { readonly allowed: readonly Allowed[]; readonly problems: readonly string[] } {
  if (!Array.isArray(raw)) return { allowed: [], problems: ['allowlist: ожидается список'] };
  const known = new Set(budgets.metrics.filter((m) => !m.info).map((m) => m.name));
  const allowed: Allowed[] = [];
  const problems: string[] = [];
  for (const [index, entry] of (raw as unknown[]).entries()) {
    const { metric, reason, decision } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    if (typeof metric !== 'string' || !known.has(metric)) problems.push(`allowlist[${index}]: метрика ${String(metric)} не названа в бюджетах как проверяемая`);
    else if (typeof reason !== 'string' || !reason.trim()) problems.push(`allowlist[${index}]: нет причины (reason)`);
    else if (typeof decision !== 'string' || !decision.trim()) problems.push(`allowlist[${index}]: нет решения владельца (decision)`);
    else allowed.push({ metric, reason, decision });
  }
  return { allowed, problems };
}

/** `mem` - мера памяти платформы (`footprint` или `Pss`): меры разные и между платформами не сравниваются. */
export function compare(base: Measurement, after: Measurement, budgets: Budgets, allowed: readonly Allowed[], mem: string): Row[] {
  return budgets.metrics.map((metric) => {
    const name = metric.name.replace('{mem}', mem);
    const before = base.summary[name]?.median ?? null;
    const now = after.summary[name]?.median ?? null;
    const limit = metric.info ? null : (metric.max ?? (before === null ? null : before * (1 + budgets.tolerance)));
    const exception = allowed.find((a) => a.metric === metric.name);
    let status: Status;
    if (now === null) status = 'не измерено';
    else if (metric.info) status = 'справочно';
    else if (limit === null) status = 'нет базы';
    else if (now <= limit) status = 'в допуске';
    else status = exception ? 'расхождение принято' : 'выше допуска';
    const note = [metric.note, status === 'расхождение принято' ? `${exception!.reason} (${exception!.decision})` : undefined].filter(Boolean).join('; ');
    return { name, base: before, after: now, limit, status, note };
  });
}

/**
 * Квадратичное копирование вывода: время на строку растёт вместе с объёмом. Сравниваются самый маленький и самый большой объём;
 * при линейном пути отношение около единицы, при квадратичном - около отношения объёмов (у объёмов 1:4 - около четырёх).
 */
export function linearity(after: Measurement, budgets: Budgets): { readonly growth: number | null; readonly ok: boolean; readonly text: string } {
  const { metric, sizes, maxPerLineGrowth } = budgets.linear;
  const perLine = [Math.min(...sizes), Math.max(...sizes)].map((lines) => {
    const median = after.summary[metric.replace('{lines}', String(lines))]?.median;
    return median === undefined ? null : median / lines;
  });
  const [small, large] = perLine;
  if (small === null || small === undefined || large === null || large === undefined) return { growth: null, ok: false, text: 'линейность вывода: не измерено' };
  const growth = large / small;
  const ok = growth <= maxPerLineGrowth;
  return { growth, ok, text: `линейность вывода: время на строку на ${Math.max(...sizes)} строках к ${Math.min(...sizes)} - ${growth.toFixed(2)} (не более ${maxPerLineGrowth}): ${ok ? 'линейно' : 'НЕЛИНЕЙНО'}` };
}

const show = (x: number | null): string => (x === null ? '-' : Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2));

export function table(rows: readonly Row[]): string {
  return [
    '| Метрика (медиана) | База ai-cyborg | После (ядро) | Допуск, не более | Итог | Примечание |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.name} | ${show(r.base)} | ${show(r.after)} | ${show(r.limit)} | ${r.status} | ${r.note} |`),
  ].join('\n');
}

/** Что делает прогон красным: сломанный замер и нелинейный вывод всегда, расхождения с допуском - только в строгом режиме. */
export function failuresOf(rows: readonly Row[], line: { readonly ok: boolean; readonly text: string }, after: Measurement, problems: readonly string[], strict: boolean): string[] {
  const out = [...problems, ...after.failures];
  if (!line.ok) out.push(line.text);
  if (strict) out.push(...rows.filter((r) => r.status === 'выше допуска' || r.status === 'не измерено' || r.status === 'нет базы').map((r) => `${r.name}: ${r.status}`));
  return out;
}
