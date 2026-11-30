// Проверка текста редактора: ошибка разбора JSON с позицией и нарушения схемы (подмножество JSON Schema ядра) с позицией значения.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkJson } from '../schema.ts';

const schema = {
  type: 'object',
  required: ['name'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 2, pattern: '^[a-z]+$' },
    size: { type: 'integer', minimum: 8, maximum: 32 },
    mode: { enum: ['a', 'b'] },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 2, uniqueItems: true },
  },
};

describe('checkJson: разбор', () => {
  it('годный JSON без схемы - замечаний нет; любое значение корня', () => {
    for (const text of ['{}', '[1, 2]', '"s"', '12.5e3', 'null', ' { "a" : [ true , false ] } \n']) assert.deepEqual(checkJson(text, null), [], text);
  });

  it('синтаксис: позиция ошибки - строка и столбец с единицы', () => {
    assert.deepEqual(checkJson('{\n  "name": ,\n}', null), [{ line: 2, column: 11, message: 'неожиданный символ' }]);
    assert.deepEqual(checkJson('{"a": 1,}', null).map((p) => p.line), [1]);
    assert.equal(checkJson('{"a": 1} x', null)[0]?.message, 'лишний текст после значения');
    assert.equal(checkJson('{"a": "не закрыта', null)[0]?.message, 'строка не закрыта');
    assert.equal(checkJson('', null)[0]?.message, 'текст оборван');
    assert.equal(checkJson('{a: 1}', null)[0]?.message, 'ожидалось имя поля в кавычках');
  });

  it('комментарии и висящие запятые не годятся, как у JSON.parse', () => {
    for (const text of ['{/* c */}', '[1,]', '{"a":1,}', "{'a':1}"]) {
      assert.throws(() => JSON.parse(text));
      assert.equal(checkJson(text, null).length, 1, text);
    }
  });
});

describe('checkJson: схема', () => {
  it('годное значение проходит', () => {
    assert.deepEqual(checkJson('{"name": "abc", "size": 12, "mode": "a", "tags": ["x"]}', schema), []);
  });

  it('каждое нарушение называет указатель и стоит на строке значения', () => {
    const text = ['{', '  "name": "A",', '  "size": 99,', '  "mode": "z",', '  "tags": ["x", "x", 3],', '  "extra": 1', '}'].join('\n');
    const found = checkJson(text, schema);
    const byLine = (n: number) => found.filter((p) => p.line === n).map((p) => p.message).sort();
    assert.deepEqual(byLine(2), ['/name: длина >= 2', '/name: не подходит под ^[a-z]+$'].sort());
    assert.deepEqual(byLine(3), ['/size: ожидается <= 32']);
    assert.deepEqual(byLine(4), ['/mode: допустимо "a", "b"']);
    assert.deepEqual(byLine(5), ['/tags: элементы повторяются', '/tags: элементов <= 2', '/tags/2: ожидается string, получено integer'].sort());
    assert.deepEqual(byLine(6), ['/extra: значение запрещено схемой']);
  });

  it('нет обязательного поля - замечание на объекте', () => {
    assert.deepEqual(checkJson('{}', schema), [{ line: 1, column: 1, message: '/: нет обязательного поля name' }]);
  });

  it('тип: число принимается как number, целое как integer, дробное не integer', () => {
    assert.deepEqual(checkJson('1', { type: 'number' }), []);
    assert.deepEqual(checkJson('1.5', { type: 'integer' }).map((p) => p.message), ['/: ожидается integer, получено number']);
    assert.deepEqual(checkJson('null', { type: ['string', 'null'] }), []);
  });

  it('const, exclusiveMinimum, minItems, minLength в символах', () => {
    assert.deepEqual(checkJson('{"a":1,"b":2}', { const: { b: 2, a: 1 } }), [], 'порядок ключей не важен');
    assert.equal(checkJson('2', { exclusiveMinimum: 2 })[0]?.message, '/: ожидается > 2');
    assert.equal(checkJson('[]', { minItems: 1 })[0]?.message, '/: элементов >= 1');
    assert.deepEqual(checkJson('"😀"', { maxLength: 1 }), [], 'пара суррогатов - один символ');
  });

  it('ключ вне подмножества и неверная схема - замечание о схеме, а не молчаливый пропуск', () => {
    assert.match(checkJson('1', { oneOf: [] })[0]?.message ?? '', /ключ oneOf не поддерживается/);
    assert.match(checkJson('1', { type: 'weird' })[0]?.message ?? '', /схема #\/type/);
    assert.match(checkJson('{}', { properties: { a: { minimum: 'x' } } })[0]?.message ?? '', /схема #\/properties\/a\/minimum/);
  });
});
