// Настройки видов (ui/prefs.ts): перенос test/prefs.test.ts ai-cyborg (`readChoice`), утверждения те же. Меняется носитель: вместо localStorage окна - память вида (`ctx.state`),
// «хранилище недоступно» - запись в память вида отказала; значение живёт до закрытия окна.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readChoice, statePrefs } from '../ui/prefs.ts';

const stateOf = (value?: unknown, fail = false) => {
  const saved: unknown[] = [];
  return { saved, ctx: { state: { value, set: async (v: unknown) => (fail ? Promise.reject(new Error('нет места')) : void saved.push(v)) } } as never };
};

describe('FR-10002 настройки видов: память вида и readChoice', () => {
  it('значение, записанное в память вида, читается под тем же ключом; запись сохраняет прежние ключи', () => {
    const { ctx, saved } = stateOf({ 'cyborg.x': '5', 'cyborg.n': 7 });
    const prefs = statePrefs(ctx);
    assert.equal(prefs.read('cyborg.x'), '5');
    assert.equal(prefs.read('cyborg.n'), null, 'не строка - как нет значения');
    assert.equal(prefs.read('cyborg.none'), null);
    prefs.write('cyborg.y', '1');
    assert.equal(prefs.read('cyborg.y'), '1');
    assert.deepEqual(saved, [{ 'cyborg.x': '5', 'cyborg.y': '1' }]);
  });

  it('readChoice: допустимое сохранённое значение берётся, снятый вариант, мусор и пусто - значение по умолчанию', () => {
    const prefs = statePrefs(stateOf().ctx);
    const allowed = ['updated', 'created', 'number'] as const;
    assert.equal(readChoice(prefs, 'cyborg.mrs.sort', allowed, 'updated'), 'updated');
    prefs.write('cyborg.mrs.sort', 'number');
    assert.equal(readChoice(prefs, 'cyborg.mrs.sort', allowed, 'updated'), 'number');
    prefs.write('cyborg.mrs.sort', 'removed-in-this-version');
    assert.equal(readChoice(prefs, 'cyborg.mrs.sort', allowed, 'updated'), 'updated');
    prefs.write('cyborg.mrs.sort', '');
    assert.equal(readChoice(prefs, 'cyborg.mrs.sort', allowed, 'created'), 'created');
  });

  it('хранилище недоступно: чтение даёт значение по умолчанию, запись не бросает и держит значение до закрытия окна', async () => {
    const { ctx } = stateOf(undefined, true);
    const prefs = statePrefs(ctx);
    assert.equal(prefs.read('cyborg.mrs.filter'), null);
    assert.equal(readChoice(prefs, 'cyborg.mrs.filter', ['all', 'mine'] as const, 'all'), 'all');
    assert.doesNotThrow(() => prefs.write('cyborg.mrs.filter', 'mine'));
    await new Promise((r) => setImmediate(r));
    assert.equal(readChoice(prefs, 'cyborg.mrs.filter', ['all', 'mine'] as const, 'all'), 'mine');
  });
});
