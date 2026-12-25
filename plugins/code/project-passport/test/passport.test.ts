// Перенос test/passport.test.ts из ai-cyborg (0406ec7): проверка файлов паспорта, состояние, точка и действия окна. Проба и настройка агентом - T-22.
// Утверждения оригинала сохранены; вместо вызовов PassportService идут команды плагина, вместо node:fs - шлюз ядра.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { docLinkOk, loadState, parseState, saveState, sha256 } from '../files.ts';
import { CAPABILITIES, dotText, dotTitle, fileReasons, GROUPS, type PassportView } from '../model.ts';
import { validateAction } from '../service.ts';
import { DOC, fixture } from './kit.ts';

const reasonsOf = (view: PassportView, id: string) => view.capabilities.find((c) => c.id === id)?.reasons;

describe('перечень и точка', () => {
  it('двенадцать способностей в четырёх группах, файлы без повторов', () => {
    assert.equal(CAPABILITIES.length, 12);
    assert.deepEqual(GROUPS.map((g) => g.id), ['product', 'tech', 'work', 'upkeep']);
    assert.equal(new Set(CAPABILITIES.map((c) => c.file)).size, 12);
    assert.equal(new Set(CAPABILITIES.map((c) => c.id)).size, 12);
  });

  it('пробел по файлу: нет файла, пуст, ⚠, неподтверждённое ≈', () => {
    assert.deepEqual(fileReasons(null, false, false), ['missing']);
    assert.deepEqual(fileReasons('  \n', false, false), ['empty']);
    assert.deepEqual(fileReasons('текст ⚠', false, true), ['warn']);
    assert.deepEqual(fileReasons('текст ≈', false, true), ['approx']);
    assert.deepEqual(fileReasons('текст ≈', true, true), []);
    assert.deepEqual(fileReasons('⚠ и ≈', false, true), ['warn', 'approx']);
    assert.deepEqual(fileReasons('всё хорошо', false, true), []);
    assert.deepEqual(fileReasons('нет ссылки', false, false), ['nolink']);
  });

  it('число, «99+», «✓», «–», «…» и подсказки', () => {
    assert.equal(dotText('gaps', 4), '4');
    assert.equal(dotText('gaps', 100), '99+');
    assert.equal(dotText('clear', 0), '✓');
    assert.equal(dotText('unchecked', 0), '–');
    assert.equal(dotText('checking', 0), '…');
    assert.equal(dotTitle('gaps', 1), 'Паспорт проекта: 1 пробел');
    assert.equal(dotTitle('gaps', 3), 'Паспорт проекта: 3 пробела');
    assert.equal(dotTitle('gaps', 12), 'Паспорт проекта: 12 пробелов');
    assert.equal(dotTitle('clear', 0), 'Паспорт проекта: пробелов нет');
  });

  it('действия окна: проверка по проекту и перечню', () => {
    const repos = ['/a'];
    assert.deepEqual(validateAction({ op: 'notNeeded', capability: 'why' }, repos), { op: 'notNeeded', capability: 'why' });
    assert.equal(validateAction({ op: 'notNeeded', capability: 'nope' }, repos), null);
    assert.equal(validateAction({ op: 'confirmApprox', capability: 'why', repo: '/b' }, repos), null);
    assert.equal(validateAction({ op: 'setMain', repo: '/b' }, repos), null);
    assert.equal(validateAction({ op: 'rm -rf' }, repos), null);
  });

  it('хеш файла - sha256 hex, как в ai-cyborg: состояние из git читают оба приложения', async () => {
    assert.equal(await sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('проверка файлов', () => {
  it('проект без каталога паспорта: пробелами считаются все двенадцать способностей', async () => {
    await using f = await fixture();
    const view = await f.view();
    assert.equal(view.count, 12);
    assert.equal(view.level, 'gaps');
    assert.ok(view.capabilities.every((c) => c.reasons.includes('файла нет')));
    assert.equal(f.porcelain(f.dirs[0] as string), '', 'проверка ничего не пишет');
  });

  it('четыре причины, подтверждение ≈ пишется в состояние, файл не меняется, изменение файла снимает подтверждение', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    for (const cap of CAPABILITIES) f.put(repo, cap.file, `${DOC}\n`);
    f.put(repo, 'why.md', '');
    f.put(repo, 'behavior.md', `${DOC} ⚠`);
    f.put(repo, 'done.md', `${DOC} ≈`);
    rmSync(path.join(f.passportDir(repo), 'domain.md'));
    let view = await f.view();
    assert.equal(view.count, 4);
    assert.deepEqual(reasonsOf(view, 'why'), ['файл пуст']);
    assert.deepEqual(reasonsOf(view, 'behavior'), ['есть ⚠']);
    assert.deepEqual(reasonsOf(view, 'done'), ['≈ не подтверждено']);
    assert.deepEqual(reasonsOf(view, 'domain'), ['файла нет']);
    const before = readFileSync(path.join(f.passportDir(repo), 'done.md'), 'utf8');
    view = await f.act({ op: 'confirmApprox', capability: 'done', repo });
    assert.equal(view.count, 3);
    assert.equal(readFileSync(path.join(f.passportDir(repo), 'done.md'), 'utf8'), before);
    const status = f.porcelain(repo);
    assert.match(status, /\.cyborg\/passport\//);
    f.put(repo, 'done.md', `${DOC} ≈ изменён`);
    view = await f.view();
    assert.deepEqual(reasonsOf(view, 'done'), ['≈ не подтверждено']);
  });

  it('ссылка паспорта (от каталога паспорта или от корня): нужен существующий файл или каталог проекта, не URL, не сам паспорт и не выход за репозиторий', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    writeFileSync(path.join(repo, 'outside-target.md'), 'x');
    writeFileSync(path.join(f.base, 'out.md'), 'x');
    f.put(repo, 'why.md', 'x');
    const ok = (content: string) => docLinkOk(f.fs, repo, content);
    assert.equal(await ok('просто текст без ссылки'), false);
    assert.equal(await ok('[сайт](https://example.com/docs/a.md)'), false);
    assert.equal(await ok('[нет](../../docs/none.md)'), false);
    assert.equal(await ok('[сам паспорт](why.md)'), false);
    assert.equal(await ok('[корень](../..)'), false);
    assert.equal(await ok('[наружу](../../../out.md)'), false);
    assert.equal(await ok('[файл](../../docs/a.md#L2)'), true);
    assert.equal(await ok('[от корня](docs/a.md)'), true);
    assert.equal(await ok('[от корня со слэшем](/docs/a.md)'), true);
    assert.equal(await ok('[от корня нет](docs/none.md)'), false);
    assert.equal(await ok('[каталог паспорта от корня](.cyborg/passport/why.md)'), false);
    assert.equal(await ok('[наружу от корня](../out.md)'), false);
    assert.equal(await ok('[каталог](../../docs)'), true);
    assert.equal(await ok('сначала [нет](../../x.md), потом [есть](../../docs/a.md)'), true);
    f.put(repo, 'why.md', 'описание без единой ссылки');
    assert.deepEqual(reasonsOf(await f.view(), 'why'), ['нет ссылки на документ проекта']);
  });

  it('файл способности - ссылка за каталог паспорта: не читается, причина названа', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    f.put(repo, 'behavior.md', DOC);
    writeFileSync(path.join(f.base, 'secret.md'), 'секрет');
    symlinkSync(path.join(f.base, 'secret.md'), path.join(f.passportDir(repo), 'why.md'));
    symlinkSync(path.join(repo, 'docs', 'a.md'), path.join(f.passportDir(repo), 'done.md'));
    const view = await f.view();
    assert.deepEqual(reasonsOf(view, 'why'), ['файла нет']);
    assert.deepEqual(reasonsOf(view, 'done'), ['файла нет']);
    assert.ok(view.problems.some((p) => p.startsWith('why.md: символьная ссылка')), view.problems.join('; '));
    assert.ok(view.problems.some((p) => p.startsWith('done.md: символьная ссылка')), view.problems.join('; '));
  });

  it('найденный ответ пробы заменяет файл: принятый человеком снимает и метки, непринятый смысловой ждёт подтверждения', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    f.put(repo, 'why.md', 'описание без ссылки ⚠');
    const state = {
      version: 1,
      approxConfirmed: {},
      notNeeded: [],
      probe: {
        at: 'x',
        outcomes: {
          why: { outcome: 'found', answer: 'a', source: 'docs/a.md:1', confirmed: true },
          done: { outcome: 'found', answer: 'a', source: 'docs/a.md:1' },
          behavior: { outcome: 'found', answer: 'a', source: 'docs/a.md:1' },
          domain: { outcome: 'unknown', answer: 'a', source: '' },
        },
      },
    };
    f.put(repo, 'state.json', JSON.stringify(state));
    let view = await f.view();
    assert.deepEqual(reasonsOf(view, 'why'), []);
    assert.deepEqual(reasonsOf(view, 'done'), ['ждёт подтверждения']);
    assert.deepEqual(reasonsOf(view, 'behavior'), []);
    assert.deepEqual(reasonsOf(view, 'domain'), ['файла нет', 'не знает']);
    // «Подтвердить» и «Не то» (FR-20007): пишется только состояние.
    view = await f.act({ op: 'confirmAnswer', capability: 'done', repo });
    assert.deepEqual(reasonsOf(view, 'done'), []);
    view = await f.act({ op: 'rejectAnswer', capability: 'behavior', repo });
    assert.deepEqual(reasonsOf(view, 'behavior'), ['файла нет', 'выдумывает']);
    await assert.rejects(f.act({ op: 'confirmAnswer', capability: 'domain', repo }), /нет найденного пробой ответа/);
  });

  it('«Не нужно»: способность снята и не считается, «Нужно» возвращает, запись только в .cyborg/passport/', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    for (const cap of CAPABILITIES) f.put(repo, cap.file, DOC);
    rmSync(path.join(f.passportDir(repo), 'upkeep.md'));
    assert.equal((await f.view()).count, 1);
    let view = await f.act({ op: 'notNeeded', capability: 'upkeep' });
    assert.equal(view.count, 0);
    assert.equal(view.level, 'clear');
    assert.equal(view.capabilities.find((c) => c.id === 'upkeep')?.notNeeded, true);
    const lines = f.porcelain(repo).trim().split('\n').filter((l) => !l.includes('.cyborg/passport/'));
    assert.deepEqual(lines, []);
    view = await f.act({ op: 'needed', capability: 'upkeep' });
    assert.equal(view.count, 1);
  });

  it('проект без репозиториев: пробелов нет - «✓», как в ai-cyborg (HA-2005)', async () => {
    await using f = await fixture({ repos: 0 });
    const view = await f.view();
    assert.deepEqual([view.level, view.count, view.repos.length], ['clear', 0, 0]);
  });

  it('проект из двух репозиториев: главный не отмечен - «–»; после отметки проектные только в главном, указатель обязателен', async () => {
    await using f = await fixture({ repos: 2 });
    const [a, b] = f.dirs as [string, string];
    let view = await f.view();
    assert.equal(view.mainRepo, null);
    assert.equal(view.capabilities.every((c) => c.group === 'tech'), true);
    await assert.rejects(f.act({ op: 'notNeeded', capability: 'why' }), /Отметьте главный репозиторий/);
    for (const cap of CAPABILITIES) {
      f.put(a, cap.file, DOC);
      if (cap.group === 'tech') f.put(b, cap.file, DOC);
    }
    view = await f.view();
    assert.equal(view.level, 'unchecked');
    view = await f.act({ op: 'setMain', repo: a });
    assert.equal(view.mainRepo, a);
    assert.equal(view.count, 1);
    assert.equal(view.repos.find((r) => r.repo === b)?.pointerOk, false);
    f.put(b, 'index.md', '[Паспорт проекта](../../../repo0/.cyborg/passport/index.md)');
    view = await f.view();
    assert.equal(view.count, 0);
    assert.equal(view.level, 'clear');
  });
});

describe('состояние паспорта', () => {
  const stateOf = (dir: string) => path.join(dir, 'state.json');

  it('повреждённый файл не читается как пустой и не затирается записью', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    f.put(repo, 'state.json', '{ не json');
    assert.ok((await loadState(f.fs, repo)).problem);
    await assert.rejects(saveState(f.fs, repo, (s) => void s.notNeeded.push('why')), /запись не выполнена/);
    assert.equal(readFileSync(stateOf(f.passportDir(repo)), 'utf8'), '{ не json');
    assert.equal(typeof parseState('[]'), 'string');
    await assert.rejects(f.act({ op: 'notNeeded', capability: 'why' }), /запись не выполнена/);
    assert.ok((await f.view()).problems.some((p) => p.includes('не разобрано')));
  });

  it('символьная ссылка на месте каталога паспорта или state.json: не читается и не пишется', async () => {
    await using f = await fixture({ repos: 3 });
    const [repo, other, third] = f.dirs as [string, string, string];
    mkdirSync(path.join(repo, '.cyborg'));
    symlinkSync(other, path.join(repo, '.cyborg', 'passport'));
    assert.match(String((await loadState(f.fs, repo)).problem), /символьная ссылка/);
    await assert.rejects(saveState(f.fs, repo, (s) => void s.notNeeded.push('why')), /запись не выполнена/);
    assert.deepEqual(readdirSync(other).sort(), ['.git', 'docs']);
    mkdirSync(path.join(third, '.cyborg', 'passport'), { recursive: true });
    writeFileSync(path.join(f.base, 'secret.json'), '{}');
    symlinkSync(path.join(f.base, 'secret.json'), path.join(third, '.cyborg', 'passport', 'state.json'));
    await assert.rejects(saveState(f.fs, third, (s) => void s.notNeeded.push('why')), /запись не выполнена/);
    assert.equal(readFileSync(path.join(f.base, 'secret.json'), 'utf8'), '{}');
  });

  it('пишется с отсортированными ключами', async () => {
    await using f = await fixture();
    const repo = f.dirs[0] as string;
    await saveState(f.fs, repo, (s) => {
      s.approxConfirmed.why = 'b';
      s.approxConfirmed.done = 'a';
      s.notNeeded.push('upkeep', 'domain');
    });
    const text = readFileSync(stateOf(f.passportDir(repo)), 'utf8');
    assert.ok(text.indexOf('"done"') < text.indexOf('"why"'));
    assert.deepEqual((await loadState(f.fs, repo)).state.notNeeded, ['domain', 'upkeep']);
  });
});
