// Сравнение результата прогона с записью и allowlist расхождений (план ядра, раздел 5): расхождение допустимо только записью с причиной и ссылкой на решение,
// запись, которой не пользуется ни одно расхождение, роняет проверку. Сравниваются листья дерева наблюдения: объекты раскрываются в поля через точку,
// списки и простые значения сравниваются целиком.

export interface Allow {
  /** Сценарий или несколько: `S01`. Каждая пара (сценарий, поле) должна пригодиться. */
  scenario: string | string[];
  /** Поле наблюдения через точку: `claude.CC1.suggest`, `cli.gh`, `views.карточка`. */
  field: string;
  /** Что показывает сборка вместо записанного (null - поля нет): другое значение снова расхождение. */
  got: unknown;
  reason: string;
  /** Ссылка https на решение или задачу, где расхождение принято или записано. */
  decision: string;
}

export type Fields = Map<string, unknown>;

const isTree = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function flatten(value: unknown, prefix = '', out: Fields = new Map()): Fields {
  if (isTree(value)) {
    for (const [key, child] of Object.entries(value)) flatten(child, prefix === '' ? key : `${prefix}.${key}`, out);
  } else out.set(prefix, value);
  return out;
}

/** Равенство значений JSON без учёта порядка ключей. */
export function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isTree(a)) {
    if (!isTree(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]));
  }
  return a === b;
}

const pairKey = (scenario: string, field: string): string => `${scenario} ${field}`;
const scenariosOf = (entry: Allow): string[] => (Array.isArray(entry.scenario) ? entry.scenario : [entry.scenario]);

/** Замечания к самому allowlist: форма записи, ссылка на решение, повторы, сценарии, которые не играются. */
export function checkAllowlist(entries: unknown, played: readonly string[]): { entries: Allow[]; problems: string[] } {
  if (!Array.isArray(entries)) return { entries: [], problems: ['allowlist.json: нужен список записей'] };
  const problems: string[] = [];
  const good: Allow[] = [];
  const seen = new Set<string>();
  entries.forEach((raw: unknown, index) => {
    const where = `allowlist.json, запись ${index + 1}`;
    if (!isTree(raw)) return void problems.push(`${where}: не объект`);
    const extra = Object.keys(raw).filter((k) => !['scenario', 'field', 'got', 'reason', 'decision'].includes(k));
    if (extra.length > 0) problems.push(`${where}: лишние поля ${extra.join(', ')}`);
    const entry = raw as unknown as Allow;
    const scenarios = scenariosOf(entry);
    if (scenarios.length === 0 || !scenarios.every((s) => typeof s === 'string')) return void problems.push(`${where}: нет сценария`);
    if (typeof entry.field !== 'string' || entry.field === '') return void problems.push(`${where}: нет поля`);
    if (!('got' in raw)) problems.push(`${where}: нет got - что показывает сборка`);
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') problems.push(`${where}: нет причины`);
    if (typeof entry.decision !== 'string' || !/^https:\/\/\S+$/.test(entry.decision)) problems.push(`${where}: decision - ссылка https на решение`);
    for (const scenario of scenarios) {
      if (!played.includes(scenario)) problems.push(`${where}: сценарий ${scenario} не проигрывается`);
      const key = pairKey(scenario, entry.field);
      if (seen.has(key)) problems.push(`${where}: повтор ${scenario} ${entry.field}`);
      seen.add(key);
    }
    good.push(entry);
  });
  return { entries: good, problems };
}

export interface Compared {
  /** Расхождения без записи или с другим значением, чем записано. */
  failures: string[];
  /** Расхождения, принятые allowlist. */
  allowed: string[];
}

const show = (value: unknown, full: boolean): string => {
  const text = JSON.stringify(value) ?? 'нет';
  return full || text.length <= 600 ? text : `${text.slice(0, 600)}…`;
};

/** Сравнивает наблюдение сценария с записью; `used` копит пригодившиеся записи allowlist. */
export function compare(scenario: string, expected: unknown, actual: unknown, allow: readonly Allow[], used: Set<string>, full = false): Compared {
  const want = flatten(expected);
  const got = flatten(actual);
  const failures: string[] = [];
  const allowed: string[] = [];
  for (const field of [...new Set([...want.keys(), ...got.keys()])].sort()) {
    const a = want.has(field) ? want.get(field) : null;
    const b = got.has(field) ? got.get(field) : null;
    if (want.has(field) && got.has(field) && same(a, b)) continue;
    const entry = allow.find((e) => e.field === field && scenariosOf(e).includes(scenario));
    if (!entry) {
      failures.push(`${field}: записано ${show(want.has(field) ? a : undefined, full)}, получено ${show(got.has(field) ? b : undefined, full)}`);
      continue;
    }
    used.add(pairKey(scenario, field));
    if (same(entry.got, b)) allowed.push(field);
    else failures.push(`${field}: расхождение изменилось - в allowlist ${show(entry.got, full)}, получено ${show(got.has(field) ? b : undefined, full)}`);
  }
  return { failures, allowed };
}

/** Записи allowlist по проигранным сценариям, не пригодившиеся ни разу. */
export function unused(allow: readonly Allow[], ran: readonly string[], used: ReadonlySet<string>): string[] {
  return allow.flatMap((entry) =>
    scenariosOf(entry)
      .filter((scenario) => ran.includes(scenario) && !used.has(pairKey(scenario, entry.field)))
      .map((scenario) => `allowlist.json: ${scenario} ${entry.field} - расхождения нет, запись не нужна`),
  );
}
