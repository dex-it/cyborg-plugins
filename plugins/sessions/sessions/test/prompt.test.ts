// Сборка системного промпта сессии из фрагментов cyborg.session-prompt (FR-9001, FR-9002, FR-9003).
// Порядок: по `order` вклада (без него 1000), при равных - по id плагина-поставщика (D-00, п. 3; порядок ai-cyborg: изоляция первой).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { collectFragments } from '../prompt.ts';
import { COORDINATION_PROMPT, PARALLEL_PROMPT } from '../delegate.ts';

/** Свои поводы плагина, всегда последними. */
const OWN = `${PARALLEL_PROMPT}\n\n${COORDINATION_PROMPT}`;
import { ISOLATION_DIR, promptProvider, rig } from './kit.ts';

const isolation = (await readFile(path.join(ISOLATION_DIR, 'test', 'fixtures', 'isolation-prompt.txt'), 'utf8')).replace(/\n$/, '');
const KNOPKI = 'КНОПКИ СЛЕДУЮЩИХ ШАГОВ';

/**
 * Значение `--append-system-prompt` из аргументов запуска без повода к делегированию: его sessions дописывает последним (M-04), порядок поставщиков он не меняет.
 * Что повод есть и стоит последним, проверяет mcp-server.test.ts.
 */
const systemPrompt = (args: readonly string[]): string | undefined => {
  const text = args[args.indexOf('--append-system-prompt') + 1];
  return text === OWN ? '' : text?.replace(`\n\n${OWN}`, '');
};

test('в каждой сессии есть инструкция изоляции дословно (FR-9001, FR-9003): её передаёт sessions, worktree он не создаёт', async () => {
  await using r = await rig();
  await r.sessions.create({ cwd: r.repoA });
  await r.sessions.create({ cwd: r.repoB, addDirs: [r.repoA], prompt: 'задача' });
  for (const proc of r.pty.procs) assert.equal(systemPrompt(proc.args), isolation);
  assert.ok(r.pty.procs.every((p) => !p.args.includes('worktree')), 'sessions не просит агента создавать worktree сам');
  r.clean();
});

test('порядок ai-cyborg (FR-9001): изоляция первой, кнопки следующих шагов после неё, хотя next-actions по id раньше', async () => {
  await using r = await rig({ extra: [promptProvider('next-actions', KNOPKI)] });
  await r.sessions.create({ cwd: r.repoA });
  assert.equal(systemPrompt(r.last().args), `${isolation}\n\n${KNOPKI}`);
});

test('порядок не зависит от порядка загрузки плагинов и от числа поставщиков', async () => {
  await using r = await rig({ extra: [promptProvider('zz-last', 'ПОСЛЕДНИЙ'), promptProvider('aa-first', 'ПЕРВЫЙ'), promptProvider('mm-middle', 'СЕРЕДИНА')] });
  await r.sessions.create({ cwd: r.repoA });
  assert.equal(systemPrompt(r.last().args), `${isolation}\n\nПЕРВЫЙ\n\nСЕРЕДИНА\n\nПОСЛЕДНИЙ`);
});

test('пустой вклад и вклад из пробелов отбрасываются; без поставщиков промпта флага нет', async () => {
  await using r = await rig({ noIsolation: true, extra: [promptProvider('a-empty', ''), promptProvider('b-blank', '  \n ')] });
  await r.sessions.create({ cwd: r.repoA });
  assert.equal(systemPrompt(r.last().args), '', 'остался один повод к делегированию, фрагментов поставщиков нет');
  await using only = await rig({ noIsolation: true, extra: [promptProvider('a-empty', ''), promptProvider('c-real', 'ТЕКСТ')] });
  await only.sessions.create({ cwd: only.repoA });
  assert.equal(systemPrompt(only.last().args), 'ТЕКСТ');
});

test('сломанный поставщик запуску не мешает: вклад пропущен, причина в журнале', async () => {
  const broken = promptProvider('broken', () => {
    throw new Error('сломан');
  });
  await using r = await rig({ extra: [broken] });
  await r.sessions.create({ cwd: r.repoA });
  assert.equal(systemPrompt(r.last().args), isolation);
  assert.ok(r.logs.some((m) => m.startsWith('broken: фрагмент промпта')));
});

test('collectFragments: по order, при равных по id; без поля и не конечное число - 1000; порядок списка не влияет', async () => {
  const provider = (pluginId: string, text: string, order?: number) => ({ pluginId, version: '1.1', impl: { fragment: () => Promise.resolve(text), ...(order !== undefined && { order }) } });
  const list = [
    provider('b', 'Б'),
    provider('a', 'А'),
    provider('c', ''),
    provider('d', 'Д', Number.NaN),
    provider('e', 'Е', Number.NEGATIVE_INFINITY),
    provider('z', 'РАНЬШЕ', 5),
    provider('y', 'РАНЬШЕ-ПО-ID', 5),
    provider('f', 'ПОЗЖЕ', 1001),
  ];
  const expected = ['РАНЬШЕ-ПО-ID', 'РАНЬШЕ', 'А', 'Б', 'Д', 'Е', 'ПОЗЖЕ'];
  assert.deepEqual(await collectFragments(list, () => undefined), expected);
  assert.deepEqual(await collectFragments(list.toReversed(), () => undefined), expected);
});
