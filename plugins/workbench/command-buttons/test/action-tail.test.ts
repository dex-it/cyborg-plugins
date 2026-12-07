import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NO_OUTPUT, OutputTail, resultTitle } from '../action-tail.ts';

function run(...parts: (string | Buffer)[]): string[] {
  const tail = new OutputTail();
  for (const p of parts) tail.push(Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8'));
  return tail.finish();
}

describe('ST-22005 AC-3: строки итога', () => {
  it('ST-22005 AC-3: три строки выводятся все', () => {
    assert.deepEqual(run('a\nb\nc\n'), ['a', 'b', 'c']);
  });
  it('ST-22005 AC-3: ровно 20 строк - все 20', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    assert.deepEqual(run(lines.join('\n') + '\n'), lines);
  });
  it('ST-22005 AC-3: 21 строка - последние 20', () => {
    const lines = Array.from({ length: 21 }, (_, i) => `l${i + 1}`);
    assert.deepEqual(run(lines.join('\n') + '\n'), lines.slice(1));
  });
  it('ST-22005 AC-3: 25 строк - последние 20', () => {
    const lines = Array.from({ length: 25 }, (_, i) => `l${i + 1}`);
    const out = run(lines.join('\n') + '\n');
    assert.equal(out.length, 20);
    assert.equal(out[0], 'l6');
    assert.equal(out[19], 'l25');
  });
  it('цель п.7.21: пустые строки входят в 20', () => {
    assert.deepEqual(run('\n\nx\n'), ['', '', 'x']);
    assert.deepEqual(run('\n'.repeat(25)).length, 20);
  });
  it('цель п.7.21: незакрытая последняя строка тоже в итоге', () => {
    assert.deepEqual(run('a\nb'), ['a', 'b']);
  });
});

describe('ST-22005 AC-4: пустой вывод', () => {
  it('ST-22005 AC-4: ничего не напечатано - пустой итог, подпись «вывода нет»', () => {
    assert.deepEqual(run(), []);
    assert.equal(NO_OUTPUT, 'вывода нет');
  });
  it('цель п.7.21: вывод только из управляющих знаков - пустой итог', () => {
    assert.deepEqual(run('\x1b[0m\x1b]0;title\x07'), []);
  });
});

describe('ST-22005 AC-5 и AC-11: длина строки', () => {
  it('ST-22005 AC-5: строка 10 МБ без перевода - последние 4 КиБ с «…»', () => {
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const parts: Buffer[] = [];
    for (let i = 0; i < 160; i++) parts.push(chunk);
    const out = run(...parts);
    assert.equal(out.length, 1);
    assert.equal(out[0], '…' + 'x'.repeat(4096));
  });
  it('ST-22005 AC-5: хвост строки - последние байты, а не начало', () => {
    const out = run('a'.repeat(100000) + 'END\n');
    assert.equal(out[0], '…' + 'a'.repeat(4093) + 'END');
  });
  it('ST-22005 AC-11: ровно 4096 знаков ASCII - строка целиком, без «…»', () => {
    const s = 'a'.repeat(4096);
    assert.equal(run(s + '\n')[0], s);
  });
  it('ST-22005 AC-11: 4097 знаков - последние 4096 с «…» в начале', () => {
    const s = 'b'.repeat(4097);
    assert.equal(run(s + '\n')[0], '…' + 'b'.repeat(4096));
  });
  it('цель п.7.21: обрезка по границе знака UTF-8 (€ по 3 байта)', () => {
    const out = run('€'.repeat(2000) + '\n');
    assert.equal(out[0], '…' + '€'.repeat(1365));
    assert.ok(Buffer.byteLength(out[0].slice(1), 'utf8') <= 4096);
  });
  it('цель п.7.21: кириллица 2 байта - ровно 2048 знаков без «…» на границе', () => {
    assert.equal(run('я'.repeat(2048) + '\n')[0], 'я'.repeat(2048));
    assert.equal(run('я'.repeat(3000) + '\n')[0], '…' + 'я'.repeat(2048));
  });
  it('цель п.7.21: память ограничена - длинные строки и много строк не растут', () => {
    const big = Buffer.alloc(64 * 1024, 'z');
    const tail = new OutputTail();
    for (let i = 0; i < 200; i++) {
      tail.push(big);
      tail.push(Buffer.from('\n'));
    }
    const out = tail.finish();
    assert.equal(out.length, 20);
    for (const line of out) assert.ok(Buffer.byteLength(line, 'utf8') <= 4096 + 3);
  });
});

describe('ST-22005 AC-12: возврат каретки', () => {
  it('ST-22005 AC-12: 10%, 20%, 30% с возвратами - одна строка 30%', () => {
    assert.deepEqual(run('10%\r20%\r30%\n'), ['30%']);
  });
  it('ST-22005 AC-12: a, возврат с переводом, b - строки a и b', () => {
    assert.deepEqual(run('a\r\nb\n'), ['a', 'b']);
  });
  it('ST-22005 AC-12: цвет вокруг слова - в итоге слово без последовательности', () => {
    assert.deepEqual(run('\x1b[31mred\x1b[0m\n'), ['red']);
  });
});

describe('цель п.3.1: примеры хвоста', () => {
  it('цель п.3.1: вывод «10%\\r20%\\r30%\\n» даёт строку «30%»', () => {
    assert.deepEqual(run('10%\r20%\r30%\n'), ['30%']);
  });
  it('цель п.3.1: вывод «abcdef\\rxy\\n» даёт строку «xy», а не «xycdef»', () => {
    assert.deepEqual(run('abcdef\rxy\n'), ['xy']);
  });
});

describe('цель п.7.21: правила хвоста', () => {
  it('цель п.7.21: CR в конце потока отбрасывается, строка остаётся', () => {
    assert.deepEqual(run('abc\r'), ['abc']);
    assert.deepEqual(run('abc\r\r'), ['abc']);
  });
  it('цель п.7.21: CRLF - один разделитель, в том числе через границу push', () => {
    assert.deepEqual(run('a\r\nb\n'), ['a', 'b']);
    assert.deepEqual(run('a\r', '\nb\n'), ['a', 'b']);
    assert.deepEqual(run('a\r\n', '\r\n'), ['a', '']);
  });
  it('цель п.7.21: CSI через границу push вырезается целиком', () => {
    assert.deepEqual(run('x\x1b[3', '1mred\x1b[0m\n'), ['xred']);
  });
  it('цель п.7.21: OSC до BEL и до ESC \\ вырезается, в том числе через границу push', () => {
    assert.deepEqual(run('a\x1b]0;tit', 'le\x07b\n'), ['ab']);
    assert.deepEqual(run('a\x1b]8;;http://x\x1b\\b\n'), ['ab']);
  });
  it('цель п.7.21: табуляция остаётся, прочие управляющие убираются', () => {
    assert.deepEqual(run('a\tb\x00\x07\x08c\x7f\n'), ['a\tbc']);
  });
  it('цель п.7.21: многобайтовый знак через границу push собирается', () => {
    const bytes = Buffer.from('я\n', 'utf8');
    assert.deepEqual(run(bytes.subarray(0, 1), bytes.subarray(1)), ['я']);
  });
  it('цель п.7.21: не-UTF-8 - знак замены U+FFFD', () => {
    assert.deepEqual(run(Buffer.from([0x61, 0xff, 0x62, 0x0a])), ['a\uFFFDb']);
  });
});

describe('цель п.7.21: итог команды', () => {
  const base = { code: 0, signal: null, stopped: false };
  it('цель п.7.21: код выхода', () => {
    assert.equal(resultTitle('Сборка', base), 'Сборка: код выхода 0');
    assert.equal(resultTitle('Сборка', { ...base, code: 3 }), 'Сборка: код выхода 3');
  });
  it('цель п.7.21: остановленная - «остановлено» каким бы кодом или сигналом', () => {
    assert.equal(resultTitle('Сборка', { code: 0, signal: null, stopped: true }), 'Сборка: остановлено');
    assert.equal(resultTitle('Сборка', { code: null, signal: 'SIGTERM', stopped: true }), 'Сборка: остановлено');
  });
  it('цель п.7.21: завершение сигналом', () => {
    assert.equal(
      resultTitle('Сборка', { code: null, signal: 'SIGKILL', stopped: false }),
      'Сборка: завершено сигналом SIGKILL',
    );
  });
  it('цель п.7.21: оболочка не запущена - «не запущено» с причиной', () => {
    assert.equal(
      resultTitle('Сборка', { code: null, signal: null, stopped: false, spawnError: 'ENOENT' }),
      'Сборка: не запущено: ENOENT',
    );
  });
});
