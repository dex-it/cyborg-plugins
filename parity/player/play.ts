// npm run parity:play -- [--dir <каталог записей>] [--dump <каталог>] [--full] [S01 S5 ...]
// Проигрывает записанные сессии parity/S*/ на поставке плагинов и настоящем ядре с подставными программами из fixtures/ и сверяет с эталоном записи.
// Расхождение - только записью parity/allowlist.json; расхождение без записи, изменившееся расхождение и неиспользуемая запись - код возврата 1.
// --dump пишет увиденное прогоном в файлы формата записи: для разбора и сознательного обновления эталона (сам эталон проигрыватель не переписывает).
// --full не обрезает значения в сообщении о расхождении. Формат записей - parity/README.md. Нужен `npm run harness:link`.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkAllowlist, compare, unused } from './compare.ts';
import { readExpected, readRecords, selectRecords, toFiles, type Record_ } from './records.ts';
import type { Delivery } from './delivery.ts';
import type { World, WorldOptions } from './world.ts';

export interface Scenario {
  readonly world?: WorldOptions;
  play(world: World): Promise<Record<string, unknown>>;
}

const SCENARIO_TIMEOUT = 90_000;

const { values, positionals } = parseArgs({ options: { dir: { type: 'string' }, dump: { type: 'string' }, full: { type: 'boolean' } }, allowPositionals: true });
const dir = path.resolve(values.dir ?? path.join(import.meta.dirname, '..'));
const all = readRecords(dir);
const { records, missing } = selectRecords(all, positionals);
if (missing.length > 0) {
  console.error(`parity: нет записи для ${missing.join(', ')} в ${dir}`);
  process.exit(1);
}

const allowFile = path.join(dir, 'allowlist.json');
const played = all.filter((r) => r.manifest.status === 'played').map((r) => r.manifest.id);
const allow = checkAllowlist(existsSync(allowFile) ? (JSON.parse(readFileSync(allowFile, 'utf8')) as unknown) : [], played);
for (const problem of allow.problems) console.error(`parity: ${problem}`);

const playable = records.filter((r) => r.manifest.status === 'played');
const scratch = mkdtempSync(path.join(tmpdir(), 'cyborg-parity-delivery-'));
const used = new Set<string>();
let failed = allow.problems.length;
let delivery: Delivery | undefined;

const within = async <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`сценарий не уложился в ${ms / 1000} с`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

async function playOne(record: Record_): Promise<Record<string, unknown>> {
  // Ядро и поставка грузятся, только когда есть что играть: перечень записей читается и без `harness:link`.
  const { World } = await import('./world.ts');
  delivery ??= (await import('./delivery.ts')).buildDelivery(scratch);
  const scenario = ((await import(path.join(record.dir, 'scenario.ts'))) as { default: Scenario }).default;
  const world = await World.create(delivery, scenario.world);
  try {
    return await within(scenario.play(world), SCENARIO_TIMEOUT);
  } finally {
    await world.dispose();
  }
}

try {
  for (const record of records) {
    const { id, title, status, waits, decision } = record.manifest;
    const label = `parity: ${id} ${title}`;
    if (status === 'deferred') {
      console.log(`${label}: отложен, ждёт ${waits?.join(', ') ?? '?'}`);
      continue;
    }
    if (status === 'withdrawn') {
      console.log(`${label}: снят решением ${decision ?? '?'}`);
      continue;
    }
    const started = Date.now();
    let observed: Record<string, unknown>;
    try {
      observed = await playOne(record);
    } catch (error) {
      failed++;
      console.log(`${label}: ОШИБКА: ${error instanceof Error ? (values.full ? error.stack : error.message) : String(error)}`);
      continue;
    }
    if (values.dump) {
      const out = path.join(values.dump, record.name);
      mkdirSync(out, { recursive: true });
      for (const [name, text] of Object.entries(toFiles(observed))) writeFileSync(path.join(out, name), text);
    }
    const result = compare(id, readExpected(record), observed, allow.entries, used, values.full);
    const time = `${((Date.now() - started) / 1000).toFixed(1)} с`;
    if (result.failures.length > 0) {
      failed++;
      console.log(`${label}: РАСХОЖДЕНИЕ (${time})\n  ${result.failures.join('\n  ')}`);
    } else console.log(`${label}: совпало${result.allowed.length > 0 ? `, по allowlist: ${result.allowed.join(', ')}` : ''} (${time})`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

for (const line of unused(allow.entries, playable.map((r) => r.manifest.id), used)) {
  failed++;
  console.log(`parity: ${line}`);
}
const skipped = records.length - playable.length;
console.log(
  failed > 0
    ? `parity: не прошло (замечаний ${failed}); проиграно ${playable.length}, отложено и снято ${skipped}`
    : `parity: все ${playable.length} проигранных прошли, отложено и снято ${skipped}`,
);
process.exit(failed > 0 ? 1 : 0);
