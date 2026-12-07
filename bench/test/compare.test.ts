import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkAllowlist, compare, failuresOf, linearity, table, type Budgets, type Measurement } from '../compare.ts';
import { classify, parseProcessTable } from '../memory.ts';

const measured = (medians: Record<string, number>, failures: string[] = []): Measurement => ({
  environment: {},
  summary: Object.fromEntries(Object.entries(medians).map(([name, median]) => [name, { n: 5, min: median, median, max: median }])),
  failures,
});

const budgets: Budgets = {
  base: 'abc',
  tolerance: 0.1,
  metrics: [{ name: 'старт, мс' }, { name: 'память {mem}, МиБ' }, { name: 'эхо, мс', max: 16 }, { name: 'бандл, КиБ', info: true }],
  linear: { metric: 'поток {lines}, мс', sizes: [100, 200, 400], maxPerLineGrowth: 2 },
};

describe('сравнение с базой', () => {
  const base = measured({ 'старт, мс': 100, 'память Pss, МиБ': 100, 'эхо, мс': 5, 'бандл, КиБ': 1 });

  it('допуск - база плюс 10 процентов; абсолютный предел не зависит от базы; справочное не судится', () => {
    const rows = compare(base, measured({ 'старт, мс': 110, 'память Pss, МиБ': 111, 'эхо, мс': 16, 'бандл, КиБ': 900 }), budgets, [], 'Pss');
    assert.deepEqual(rows.map((r) => [r.name, r.status]), [['старт, мс', 'в допуске'], ['память Pss, МиБ', 'выше допуска'], ['эхо, мс', 'в допуске'], ['бандл, КиБ', 'справочно']]);
  });

  it('нет числа после или в базе - это видно, а не «в допуске»', () => {
    const rows = compare(measured({}), measured({ 'старт, мс': 1 }), budgets, [], 'Pss');
    assert.deepEqual(rows.slice(0, 2).map((r) => r.status), ['нет базы', 'не измерено']);
  });

  it('расхождение принимается только записью с причиной и решением владельца', () => {
    const bad = checkAllowlist([{ metric: 'память {mem}, МиБ', reason: 'хосты' }, { metric: 'нет такой', reason: 'r', decision: 'd' }, { metric: 'бандл, КиБ', reason: 'r', decision: 'd' }], budgets);
    assert.equal(bad.allowed.length, 0);
    assert.equal(bad.problems.length, 3);
    const good = checkAllowlist([{ metric: 'память {mem}, МиБ', reason: 'хосты', decision: 'ссылка' }], budgets);
    const rows = compare(base, measured({ 'старт, мс': 100, 'память Pss, МиБ': 500, 'эхо, мс': 5, 'бандл, КиБ': 1 }), budgets, good.allowed, 'Pss');
    assert.equal(rows[1]?.status, 'расхождение принято');
    assert.match(table(rows), /\| память Pss, МиБ \| 100 \| 500 \| 110 \| расхождение принято \| хосты \(ссылка\) \|/);
  });
});

describe('линейность вывода', () => {
  it('линейный путь проходит, квадратичный ловится', () => {
    assert.equal(linearity(measured({ 'поток 100, мс': 10, 'поток 400, мс': 44 }), budgets).ok, true);
    const quadratic = linearity(measured({ 'поток 100, мс': 10, 'поток 400, мс': 160 }), budgets);
    assert.equal(quadratic.ok, false);
    assert.equal(quadratic.growth, 4);
  });

  it('без замера проверка не проходит', () => assert.equal(linearity(measured({}), budgets).ok, false));
});

describe('что красит прогон', () => {
  const rows = compare(measured({ 'старт, мс': 100 }), measured({ 'старт, мс': 200 }), budgets, [], 'Pss');

  it('без --strict - сломанный замер и нелинейность, но не расхождение с допуском', () => {
    assert.deepEqual(failuresOf(rows, { ok: true, text: '' }, measured({}), [], false), []);
    assert.deepEqual(failuresOf(rows, { ok: false, text: 'нелинейно' }, measured({}, ['прогон 1']), ['allowlist'], false), ['allowlist', 'прогон 1', 'нелинейно']);
  });

  it('с --strict красит и расхождение, и пропущенная метрика', () => {
    assert.ok(failuresOf(rows, { ok: true, text: '' }, measured({}), [], true).includes('старт, мс: выше допуска'));
    assert.ok(failuresOf(rows, { ok: true, text: '' }, measured({}), [], true).includes('эхо, мс: не измерено'));
  });
});

describe('файлы бюджетов репозитория', () => {
  const real = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'budgets.json'), 'utf8')) as Budgets;

  it('allowlist годен, а замер пишет каждую метрику бюджетов тем же именем', () => {
    assert.deepEqual(checkAllowlist(JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'allowlist.json'), 'utf8')), real).problems, []);
    const source = readFileSync(path.join(import.meta.dirname, '..', 'run.ts'), 'utf8').replaceAll('${mem}', '{mem}');
    for (const { name } of real.metrics) if (!name.startsWith('бандл ')) assert.ok(source.includes(name), `run.ts не пишет «${name}»`);
  });
});

describe('процессы приложения', () => {
  it('главный по каталогу данных; хосты отдельно от рендереров, в том числе через zygote; программы pty не считаются', () => {
    const table = parseProcessTable(
      [
        '  10     1 /e/electron dist --user-data-dir=/d --remote-debugging-port=0',
        '  11    10 /e/electron --type=zygote',
        '  12    11 /e/electron --type=renderer --user-data-dir=/d',
        '  13    10 /e/electron --type=utility --utility-sub-type=node.mojom.NodeService',
        '  14    10 /e/electron --type=gpu-process',
        '  15    13 /bin/sh claude',
        '  20     1 /e/electron --user-data-dir=/other',
      ].join('\n'),
    );
    assert.deepEqual(classify(table, '/d'), { main: 10, renderers: [12], hosts: [13], others: [11, 14] });
  });
});
