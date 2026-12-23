// Счёт вызовов assert по тестам файла - для таблицы переноса тестов ai-cyborg (parity/ai-cyborg-tests.json): число проверок в ней
// сверяется с кодом, а не берётся на слово. Разбор - по лексемам (строки, шаблоны, комментарии и регулярки не считаются кодом):
// у TypeScript 7 нет прежнего API разбора.

export interface TestBlock {
  /** Первый аргумент it/test как в исходнике, без кавычек. */
  readonly name: string;
  /** Число вызовов assert, assert.x и assert.x.y внутри вызова it/test. */
  readonly asserts: number;
}

interface Token {
  readonly kind: 'id' | 'num' | 'str' | 're' | 'p';
  readonly text: string;
}

const ID_START = /[\p{L}_$#]/u;
const ID_PART = /[\p{L}\p{N}_$#]/u;
const VALUE_KEYWORDS = /^(return|typeof|case|in|of|delete|void|throw|new|await|yield|else|do)$/;

function lex(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const regexAllowed = (): boolean => {
    const prev = out.at(-1);
    if (!prev) return true;
    if (prev.kind === 'id') return VALUE_KEYWORDS.test(prev.text);
    if (prev.kind !== 'p') return false;
    return !/^[)\]}]$/.test(prev.text);
  };
  const quoted = (quote: string): void => {
    i++;
    while (i < src.length && src[i] !== quote && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
    i++;
  };
  const template = (): void => {
    i++;
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') {
        i += 2;
        continue;
      }
      if (src[i] === '$' && src[i + 1] === '{') {
        i += 2;
        for (let depth = 1; i < src.length && depth > 0; ) {
          const c = src[i];
          if (c === '`') template();
          else if (c === '"' || c === "'") quoted(c);
          else {
            if (c === '{') depth++;
            else if (c === '}') depth--;
            i++;
          }
        }
        continue;
      }
      i++;
    }
    i++;
  };
  while (i < src.length) {
    const c = src[i] ?? '';
    const start = i;
    if (/\s/.test(c)) i++;
    else if (c === '/' && src[i + 1] === '/') while (i < src.length && src[i] !== '\n') i++;
    else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'") {
      quoted(c);
      out.push({ kind: 'str', text: src.slice(start + 1, i - 1) });
    } else if (c === '`') {
      template();
      out.push({ kind: 'str', text: src.slice(start + 1, i - 1) });
    } else if (c === '/' && regexAllowed()) {
      let inClass = false;
      for (i++; i < src.length && (inClass || src[i] !== '/') && src[i] !== '\n'; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
      }
      for (i++; /[a-z]/.test(src[i] ?? ''); ) i++;
      out.push({ kind: 're', text: src.slice(start, i) });
    } else if (ID_START.test(c)) {
      while (i < src.length && ID_PART.test(src[i] ?? '')) i++;
      out.push({ kind: 'id', text: src.slice(start, i) });
    } else if (/\d/.test(c)) {
      while (i < src.length && /[\w.]/.test(src[i] ?? '')) i++;
      out.push({ kind: 'num', text: src.slice(start, i) });
    } else {
      i++;
      out.push({ kind: 'p', text: c });
    }
  }
  return out;
}

export function testBlocks(src: string): TestBlock[] {
  const tokens = lex(src);
  const punct = (at: number): string => (tokens[at]?.kind === 'p' ? (tokens[at]?.text ?? '') : '');
  const closing = (open: number): number => {
    for (let at = open, depth = 0; at < tokens.length; at++) {
      const c = punct(at);
      if (c === '(' || c === '{' || c === '[') depth++;
      else if ((c === ')' || c === '}' || c === ']') && --depth === 0) return at;
    }
    return tokens.length;
  };
  // Открывающая скобка вызова `name(`, `name.x(`; -1 - не вызов или это поле чужого объекта.
  const callOf = (at: number): number => {
    if (punct(at - 1) === '.' && punct(at - 2) !== '.') return -1;
    let next = at + 1;
    while (punct(next) === '.' && tokens[next + 1]?.kind === 'id') next += 2;
    return punct(next) === '(' ? next : -1;
  };
  const asserts: number[] = [];
  const blocks: { name: string; from: number; to: number }[] = [];
  tokens.forEach((token, at) => {
    if (token.kind !== 'id') return;
    if (token.text === 'assert') {
      if (callOf(at) >= 0) asserts.push(at);
      return;
    }
    if (token.text !== 'it' && token.text !== 'test') return;
    const open = callOf(at);
    const name = open < 0 ? undefined : tokens[open + 1];
    if (name && (name.kind === 'str' || name.kind === 'id')) blocks.push({ name: name.text, from: at, to: closing(open) });
  });
  return blocks.map((b) => ({ name: b.name, asserts: asserts.filter((a) => a > b.from && a < b.to).length }));
}
