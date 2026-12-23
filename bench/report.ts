// npm run bench:report -- --base <base.json> --app <app.json> [--out <файл.md>] [--strict]
// Таблица «база - после - допуск» из двух замеров, снятых на одной машине. Без --strict красят только сломанный замер,
// негодный allowlist и нелинейный вывод; расхождения с допуском решает владелец (bench/allowlist.json).

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkAllowlist, compare, failuresOf, linearity, table, type Budgets, type Measurement } from './compare.ts';

const { values } = parseArgs({ options: { base: { type: 'string' }, app: { type: 'string' }, out: { type: 'string' }, strict: { type: 'boolean' } } });
if (!values.base || !values.app) {
  console.error('bench:report: нужны --base <замер ai-cyborg> и --app <замер приложения на ядре>');
  process.exit(2);
}
const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const budgets = read<Budgets>(path.join(import.meta.dirname, 'budgets.json'));
const base = read<Measurement>(values.base);
const after = read<Measurement>(values.app);
const { allowed, problems } = checkAllowlist(read<unknown>(path.join(import.meta.dirname, 'allowlist.json')), budgets);
const mem = String(after.environment.platform) === 'darwin' ? 'footprint' : 'Pss';
const rows = compare(base, after, budgets, allowed, mem);
const line = linearity(after, budgets);
const describe = (m: Measurement): string => ['machine', 'cpu', 'os', 'electron', 'commit', 'loadavgAtStart'].map((k) => `${k}: ${String(m.environment[k] ?? '-')}`).join('; ');
const report = [
  `## Бюджеты производительности (${String(after.environment.platform)})`,
  '',
  `База - ${describe(base)}.`,
  `После - ${describe(after)}.`,
  '',
  table(rows),
  '',
  line.text,
  ...(base.failures.length ? ['', 'Неудавшиеся замеры базы:', ...base.failures.map((f) => `- ${f}`)] : []),
].join('\n');
console.log(report);
if (values.out) writeFileSync(values.out, `${report}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);

const failures = failuresOf(rows, line, after, problems, values.strict === true);
if (failures.length) {
  console.error(`\nbench:report: отказ\n${failures.map((f) => `- ${f}`).join('\n')}`);
  process.exit(1);
}
