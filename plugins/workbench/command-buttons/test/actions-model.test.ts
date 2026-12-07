import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applicable, BUILTIN_LABELS, BUILTIN_TREE, GESTURES, gestureLabel, isGesture, maskMatches, parseMask, type ActionRecord } from '../actions.ts';

const rec = (extra: Partial<ActionRecord> = {}): ActionRecord => ({ place: 'tree', label: 'Тесты', kind: 'agent', text: 't', submit: true, applies: 'any', from: 'global', disabled: false, ...extra });
const patterns = (mask: string): string[] => {
  const parsed = parseMask(mask);
  assert.ok('patterns' in parsed, JSON.stringify(parsed));
  return parsed.patterns;
};

describe('Действия: маска имени', () => {
  it('ST-22001 AC-2: маска «*.TEST.ts» показывает пункт у a.test.ts - регистр не важен', () => {
    assert.equal(applicable(rec({ mask: '*.TEST.ts' }), { kind: 'file', name: 'a.test.ts' }), true);
    assert.equal(applicable(rec({ mask: '*.TEST.ts' }), { kind: 'file', name: 'a.ts' }), false);
  });

  it('ST-22001 AC-15: «*.test.ts, *.spec.ts» - пункт у a.test.ts и b.spec.ts, нет у c.ts', () => {
    const r = rec({ mask: '*.test.ts, *.spec.ts' });
    assert.deepEqual(patterns('*.test.ts, *.spec.ts'), ['*.test.ts', '*.spec.ts']);
    assert.equal(applicable(r, { kind: 'file', name: 'a.test.ts' }), true);
    assert.equal(applicable(r, { kind: 'file', name: 'b.spec.ts' }), true);
    assert.equal(applicable(r, { kind: 'file', name: 'c.ts' }), false);
  });

  it('ST-22001 AC-16: маска из запятой или пробелов - «пустой шаблон в маске», «src/*» - «маска сверяется с именем, без /»', () => {
    assert.deepEqual(parseMask(','), { issue: 'пустой шаблон в маске' });
    assert.deepEqual(parseMask('   '), { issue: 'пустой шаблон в маске' });
    assert.deepEqual(parseMask('*.ts,'), { issue: 'пустой шаблон в маске' });
    assert.deepEqual(parseMask('src/*'), { issue: 'маска сверяется с именем, без /' });
    assert.deepEqual(parseMask(''), { patterns: [] }, 'пустая маска - любое имя');
  });

  it('цель п.6.3: «*.TS» находит a.ts, маска сверяется только с именем', () => {
    assert.equal(maskMatches(patterns('*.TS'), 'a.ts'), true);
    assert.equal(maskMatches(patterns('*.TS'), 'a.tsx'), false);
    assert.ok('issue' in parseMask('src/*'));
  });

  it('цель п.7.26: «?» - одна кодовая точка, регистр - приведение обеих строк к нижнему', () => {
    assert.equal(maskMatches(['a?.ts'], 'a😀.ts'), true, 'знак вне BMP - одна кодовая точка');
    assert.equal(maskMatches(['a??.ts'], 'a😀.ts'), false);
    assert.equal(maskMatches(['ПРИМЕР*'], 'пример.md'), true);
    assert.equal(maskMatches(['*'], ''), true);
    assert.equal(maskMatches(['?'], ''), false);
    assert.equal(maskMatches(['a*b*c'], 'axxbyyc'), true);
    assert.equal(maskMatches(['a*b*c'], 'axxbyy'), false);
  });

  it('маска «*a*a*a*a*b» на имени из 255 знаков без «b» - без экспоненциального перебора', () => {
    const started = Date.now();
    assert.equal(maskMatches(['*a*a*a*a*a*a*a*a*b'], 'a'.repeat(255)), false);
    assert.ok(Date.now() - started < 200);
  });
});

describe('Действия: применимость', () => {
  it('ST-22001 AC-3: пункт для каталогов не показан у файла; «корень» - только у корня', () => {
    const dir = rec({ applies: 'dir', mask: '*.ts' });
    assert.equal(applicable(dir, { kind: 'file', name: 'a.ts' }), false);
    assert.equal(applicable(dir, { kind: 'dir', name: 'a.ts' }), true);
    const root = rec({ applies: 'root' });
    assert.equal(applicable(root, { kind: 'root', name: 'repo' }), true);
    assert.equal(applicable(root, { kind: 'dir', name: 'repo' }), false);
    assert.equal(applicable(root, { kind: 'file', name: 'repo' }), false);
    assert.equal(applicable(rec(), { kind: 'root', name: 'repo' }), true, 'любая строка');
  });
});

describe('Действия: встроенные пункты и жесты', () => {
  it('шесть встроенных, Shift и правый клик у «Копировать путь», «Запустить в терминале» - только файл, «Удалить» - не у корня', () => {
    assert.deepEqual(BUILTIN_TREE.map((b) => b.label), Object.values(BUILTIN_LABELS));
    assert.ok(BUILTIN_TREE.every((b) => b.kind === 'builtin' && b.from === 'builtin' && b.place === 'tree'));
    assert.equal(BUILTIN_TREE[0].gesture, 'shift+right');
    assert.equal(BUILTIN_TREE.find((b) => b.label === BUILTIN_LABELS.run)?.applies, 'file');
    const trash = BUILTIN_TREE.find((b) => b.label === BUILTIN_LABELS.trash)!;
    assert.deepEqual([applicable(trash, { kind: 'file', name: 'a' }), applicable(trash, { kind: 'dir', name: 'a' }), applicable(trash, { kind: 'root', name: 'a' })], [true, true, false]);
  });

  it('цель п.7.25: жест хранится одним значением, «Ctrl» в подписи на macOS - «Cmd»', () => {
    assert.equal(gestureLabel('ctrl+left', false), 'Ctrl+левый клик');
    assert.equal(gestureLabel('ctrl+left', true), 'Cmd+левый клик');
    assert.equal(gestureLabel('middle', true), 'Средний клик');
    assert.equal(gestureLabel('shift+right', true), 'Shift+правый клик');
  });

  it('цель п.8 (Cmd вместо Ctrl): подписи всех ctrl-жестов на macOS называют Cmd, на Linux - Ctrl', () => {
    for (const g of GESTURES.filter((x) => x.startsWith('ctrl+'))) {
      assert.match(gestureLabel(g, true), /^Cmd\+/);
      assert.match(gestureLabel(g, false), /^Ctrl\+/);
    }
  });

  it('цель п.7.19: значения жестов латиницей, перечень закрыт', () => {
    assert.equal(GESTURES.length, 10);
    assert.ok(GESTURES.every((g) => /^[a-z+]+$/.test(g)));
    assert.equal(isGesture('ctrl+shift+left'), false);
    assert.equal(isGesture('left'), false);
    assert.equal(isGesture('right'), false);
    assert.equal(isGesture('alt+middle'), true);
  });
});
