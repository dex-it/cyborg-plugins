import type { Problem } from './protocol.ts';

// Проверка текста редактора (`cyborg.editor.openWithValidation`): разбор JSON с позициями значений и подмножество JSON Schema, то же по составу ключей, что проверяет ядро
// (`type`, `enum`, `const`, границы, `pattern`, `items`, `required`, `properties`, `additionalProperties`). Функция проверки через границу плагинов не проходит,
// поэтому схема приходит данными, а замечания возвращаются строкой и столбцом: вид ставит по ним маркеры Monaco. Ключ вне подмножества - замечание о схеме, а не молчаливый пропуск.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Ошибка разбора с позицией (смещение в тексте). */
class ParseError extends Error {
  readonly at: number;
  constructor(message: string, at: number) {
    super(message);
    this.at = at;
  }
}

interface Parsed {
  readonly value: Json;
  /** Смещение начала значения по указателю JSON (`/a/0/b`; корень - пустая строка). */
  readonly where: ReadonlyMap<string, number>;
}

const pointer = (at: string, key: string | number): string => `${at}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`;

/** Строгий JSON (RFC 8259) без комментариев и висящих запятых: так же читает `JSON.parse`, который ядро применяет к файлам. */
function parse(text: string): Parsed {
  const where = new Map<string, number>();
  let i = 0;
  const fail = (message: string): never => {
    throw new ParseError(message, Math.min(i, text.length));
  };
  const space = (): void => {
    while (i < text.length && ' \t\n\r'.includes(text[i] ?? '')) i++;
  };
  const literal = (word: string, value: Json): Json => {
    if (!text.startsWith(word, i)) return fail('неожиданный символ');
    i += word.length;
    return value;
  };
  const string = (): string => {
    const start = i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') i++;
      else if ((text.codePointAt(i) ?? 0) < 0x20) return fail('управляющий символ в строке');
      i++;
    }
    if (i >= text.length) {
      i = start;
      return fail('строка не закрыта');
    }
    i++;
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      i = start;
      return fail('неверная строка');
    }
  };
  const value = (at: string): Json => {
    space();
    where.set(at, i);
    const c = text[i];
    if (c === '{') {
      i++;
      const out: { [key: string]: Json } = {};
      space();
      if (text[i] === '}') return (i++, out);
      for (;;) {
        space();
        if (text[i] !== '"') return fail('ожидалось имя поля в кавычках');
        const key = string();
        space();
        if (text[i] !== ':') return fail('ожидалось «:»');
        i++;
        out[key] = value(pointer(at, key));
        space();
        if (text[i] === ',') (i++, space());
        else if (text[i] === '}') return (i++, out);
        else return fail('ожидалось «,» или «}»');
      }
    }
    if (c === '[') {
      i++;
      const out: Json[] = [];
      space();
      if (text[i] === ']') return (i++, out);
      for (;;) {
        out.push(value(pointer(at, out.length)));
        space();
        if (text[i] === ',') i++;
        else if (text[i] === ']') return (i++, out);
        else return fail('ожидалось «,» или «]»');
      }
    }
    if (c === '"') return string();
    if (c === 't') return literal('true', true);
    if (c === 'f') return literal('false', false);
    if (c === 'n') return literal('null', null);
    const number = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
    if (number === null) return fail(i >= text.length ? 'текст оборван' : 'неожиданный символ');
    i += number[0].length;
    return Number(number[0]);
  };
  const root = value('');
  space();
  if (i < text.length) fail('лишний текст после значения');
  return { value: root, where };
}

const typeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v);
const canon = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (isRecord(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly']);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

interface Failure {
  readonly at: string;
  readonly message: string;
}

/** Замечания значения по схеме: указатель и причина. Ошибка самой схемы - исключение `Error` с текстом. */
function validate(schema: unknown, value: unknown, at: string, out: Failure[], path = '#'): void {
  if (schema === true) return;
  if (schema === false) return void out.push({ at, message: 'значение запрещено схемой' });
  if (!isRecord(schema)) throw new Error(`схема ${path}: нужен объект или boolean`);
  const say = (message: string): void => void out.push({ at, message });
  for (const [key, rule] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key)) continue;
    switch (key) {
      case 'type': {
        const list: unknown = typeof rule === 'string' ? [rule] : rule;
        if (!Array.isArray(list) || list.length === 0 || !list.every((t) => typeof t === 'string' && TYPES.has(t))) throw new Error(`схема ${path}/type: тип из ${[...TYPES].join(', ')} или их список`);
        const actual = typeOf(value);
        if (!list.some((t) => t === actual || (t === 'number' && actual === 'integer'))) say(`ожидается ${list.join(' или ')}, получено ${actual}`);
        break;
      }
      case 'enum':
        if (!Array.isArray(rule) || rule.length === 0) throw new Error(`схема ${path}/enum: непустой список`);
        if (!rule.some((x) => canon(x) === canon(value))) say(`допустимо ${rule.map((x) => JSON.stringify(x)).join(', ')}`);
        break;
      case 'const':
        if (canon(rule) !== canon(value)) say(`допустимо только ${canon(rule)}`);
        break;
      case 'minimum':
      case 'maximum':
      case 'exclusiveMinimum':
      case 'exclusiveMaximum': {
        if (typeof rule !== 'number' || !Number.isFinite(rule)) throw new Error(`схема ${path}/${key}: число`);
        if (typeof value !== 'number') break;
        const ok = key === 'minimum' ? value >= rule : key === 'maximum' ? value <= rule : key === 'exclusiveMinimum' ? value > rule : value < rule;
        const sign = key === 'minimum' ? '>=' : key === 'maximum' ? '<=' : key === 'exclusiveMinimum' ? '>' : '<';
        if (!ok) say(`ожидается ${sign} ${String(rule)}`);
        break;
      }
      case 'minLength':
      case 'maxLength': {
        if (!count(rule)) throw new Error(`схема ${path}/${key}: целое >= 0`);
        if (typeof value !== 'string') break;
        const n = Array.from(value).length;
        if (key === 'minLength' ? n < rule : n > rule) say(`длина ${key === 'minLength' ? '>=' : '<='} ${String(rule)}`);
        break;
      }
      case 'pattern': {
        let re: RegExp;
        try {
          re = new RegExp(String(rule), 'u');
        } catch {
          throw new Error(`схема ${path}/pattern: регулярное выражение`);
        }
        if (typeof rule !== 'string') throw new Error(`схема ${path}/pattern: регулярное выражение`);
        if (typeof value === 'string' && !re.test(value)) say(`не подходит под ${re.source}`);
        break;
      }
      case 'minItems':
      case 'maxItems':
        if (!count(rule)) throw new Error(`схема ${path}/${key}: целое >= 0`);
        if (Array.isArray(value) && (key === 'minItems' ? value.length < rule : value.length > rule)) say(`элементов ${key === 'minItems' ? '>=' : '<='} ${String(rule)}`);
        break;
      case 'uniqueItems':
        if (typeof rule !== 'boolean') throw new Error(`схема ${path}/uniqueItems: boolean`);
        if (rule && Array.isArray(value) && new Set(value.map(canon)).size !== value.length) say('элементы повторяются');
        break;
      case 'items':
        validate(rule, undefined, at, [], `${path}/items`);
        if (Array.isArray(value)) value.forEach((x, i) => validate(rule, x, pointer(at, i), out, `${path}/items`));
        break;
      case 'required':
        if (!Array.isArray(rule) || !rule.every((k) => typeof k === 'string')) throw new Error(`схема ${path}/required: список имён полей`);
        if (isRecord(value)) for (const k of rule as string[]) if (!Object.hasOwn(value, k)) out.push({ at, message: `нет обязательного поля ${k}` });
        break;
      case 'properties':
        if (!isRecord(rule)) throw new Error(`схема ${path}/properties: объект схем полей`);
        for (const [k, sub] of Object.entries(rule)) {
          validate(sub, undefined, at, [], `${path}/properties/${k}`);
          if (isRecord(value) && Object.hasOwn(value, k)) validate(sub, value[k], pointer(at, k), out, `${path}/properties/${k}`);
        }
        break;
      case 'additionalProperties': {
        const known = new Set(isRecord(schema.properties) ? Object.keys(schema.properties) : []);
        validate(rule, undefined, at, [], `${path}/additionalProperties`);
        if (isRecord(value)) for (const k of Object.keys(value)) if (!known.has(k)) validate(rule, value[k], pointer(at, k), out, `${path}/additionalProperties`);
        break;
      }
      default:
        throw new Error(`схема ${path}: ключ ${key} не поддерживается`);
    }
  }
}

/** Строка и столбец (с единицы) смещения в тексте. */
function position(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, offset));
  const line = before.split('\n').length;
  return { line, column: offset - (before.lastIndexOf('\n') + 1) + 1 };
}

/** Замечания к тексту JSON: ошибка разбора либо нарушения схемы. Пустой список - текст годен. Схема не названа - проверяется только синтаксис. */
export function checkJson(text: string, schema: Readonly<Record<string, unknown>> | null): Problem[] {
  let parsed: Parsed;
  try {
    parsed = parse(text);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    return [{ ...position(text, error.at), message: error.message }];
  }
  if (schema === null) return [];
  const found: Failure[] = [];
  try {
    validate(schema, parsed.value, '', found);
  } catch (error) {
    return [{ line: 1, column: 1, message: error instanceof Error ? error.message : String(error) }];
  }
  return found.map((f) => ({ ...position(text, parsed.where.get(f.at) ?? 0), message: `${f.at === '' ? '/' : f.at}: ${f.message}` }));
}
