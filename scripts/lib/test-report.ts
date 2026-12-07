// Сводная таблица тестов плагинов (V-02): итоги `node --test` каждого плагина собираются в одну.

export interface Counts {
  readonly tests: number;
  readonly pass: number;
  readonly fail: number;
  readonly skipped: number;
}

export interface ReportRow {
  readonly plugin: string;
  /** `null` - у плагина нет скрипта test. */
  readonly counts: Counts | null;
  readonly ok: boolean;
}

/** Строки итога репортёра spec (`ℹ tests 3`) и tap (`# tests 3`); несколько прогонов одного скрипта складываются. */
export function readCounts(output: string): Counts {
  const sum = (name: string): number => [...output.matchAll(new RegExp(`^(?:ℹ|#) ${name} (\\d+)\\s*$`, 'gm'))].reduce((n, m) => n + Number(m[1]), 0);
  return { tests: sum('tests'), pass: sum('pass'), fail: sum('fail'), skipped: sum('skipped') };
}

export function reportTable(rows: readonly ReportRow[]): string {
  const total = (key: keyof Counts): number => rows.reduce((n, r) => n + (r.counts?.[key] ?? 0), 0);
  const line = (cells: readonly (string | number)[]): string => `| ${cells.join(' | ')} |`;
  return [
    line(['Плагин', 'Тестов', 'Прошло', 'Упало', 'Пропущено', 'Итог']),
    line(['---', '---', '---', '---', '---', '---']),
    ...rows.map((r) => line([r.plugin, r.counts?.tests ?? '-', r.counts?.pass ?? '-', r.counts?.fail ?? '-', r.counts?.skipped ?? '-', r.ok ? (r.counts ? 'зелёный' : 'тестов нет') : 'красный'])),
    line(['Всего', total('tests'), total('pass'), total('fail'), total('skipped'), rows.every((r) => r.ok) ? 'зелёный' : 'красный']),
  ].join('\n');
}
