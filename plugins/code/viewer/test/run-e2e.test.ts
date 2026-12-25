// Запуск файла на настоящем ядре: настоящие `viewer` и `git`, настоящие `sh`, `sha256sum` или `shasum`, `readlink`, подставные только `osascript` (macOS) и эмулятор терминала (Linux):
// они записывают аргументы и сами выполняют переданную команду, как это сделало бы окно терминала. Окна подтверждения - слой диалогов ядра.
// Показывают: неодобренный файл спрашивает, одобрение действует на то же содержимое и ту же команду, подмена между одобрением и запуском отказывает, имена не исполняются как текст команды.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { ShownDialog } from '@cyborg-harness/core';
import type { Terminal as TerminalContract } from '@cyborg-plugins/contracts';
import { mounted, neighbor, repo, rig, until, type Mounted, type Rig } from './kit.ts';
import { until as untilDom } from './dom.ts';
import type { RunReply } from '../run-file.ts';

const mac = process.platform === 'darwin';
const supported = mac || process.platform === 'linux';

/** Подставной терминал: записывает аргументы (разделитель NUL) и исполняет команду с «Enter» на вводе, вывод - в `term.out`. */
const FAKE = (macos: boolean): string =>
  [
    '#!/bin/sh',
    'd=$(dirname "$0")',
    macos ? 'while [ "$1" = "-e" ]; do shift 2; done' : 'shift',
    `printf '%s\\0' "$@" > "$d/term.args"`,
    'echo | "$@" > "$d/term.out" 2>&1',
    'echo done > "$d/term.done"',
  ].join('\n');

interface Terminal {
  readonly dir: string;
  env(extra?: Record<string, string>): Record<string, string>;
  args(): string[];
  out(): string;
  done(): boolean;
  launched(): boolean;
  [Symbol.dispose](): void;
}

function terminal(): Terminal {
  const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-term-'));
  const name = mac ? 'osascript' : 'x-terminal-emulator';
  writeFileSync(path.join(dir, name), FAKE(mac));
  chmodSync(path.join(dir, name), 0o755);
  // Оболочка входа без профиля: так `$SHELL -lc` не подтягивает чужой PATH (как `fixtures/fake-bin/shell`).
  writeFileSync(path.join(dir, 'shell'), '#!/bin/sh\nshift\nexec /bin/sh -c "$@"\n');
  chmodSync(path.join(dir, 'shell'), 0o755);
  const file = (n: string): string => path.join(dir, n);
  return {
    dir,
    env: (extra = {}) => ({ PATH: `${dir}:/usr/bin:/bin`, HOME: dir, SHELL: file('shell'), DISPLAY: ':0', ...extra }),
    args: () => (existsSync(file('term.args')) ? readFileSync(file('term.args'), 'utf8').split('\0').slice(0, -1) : []),
    out: () => (existsSync(file('term.out')) ? readFileSync(file('term.out'), 'utf8') : ''),
    done: () => existsSync(file('term.done')),
    launched: () => existsSync(file('term.args')),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const dialogOf = (t: Rig, title?: string): Promise<ShownDialog> => until(`диалог${title ? ` «${title}»` : ''}`, () => (t.kernel.window.dialog && (title === undefined || (t.kernel.window.dialog.spec.kind === 'ask' && t.kernel.window.dialog.spec.title === title)) ? t.kernel.window.dialog : undefined));
const askOf = (d: ShownDialog): { title: string; message: string; buttons: string[] } => {
  assert.equal(d.spec.kind, 'ask');
  const spec = d.spec as unknown as { title: string; message?: string; buttons: { id: string }[] };
  return { title: spec.title, message: spec.message ?? '', buttons: spec.buttons.map((b) => b.id) };
};
const runFile = (t: Rig, file: string, ...extra: unknown[]): Promise<RunReply> => t.kernel.runOwn('viewer', 'viewer.run', file, ...extra) as Promise<RunReply>;

describe('запуск файла на ядре: одобрение', { skip: !supported }, () => {
  it('неодобренный файл: предупреждение с путём, каталогом и точной командой; «Запустить» - окно терминала выполняет файл в его каталоге и ждёт Enter', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('tools/run me.sh', 'echo "ran in $PWD"\nexit 3\n');
    const pending = runFile(t, file);
    const d = askOf(await dialogOf(t, 'Запустить файл в терминале?'));
    assert.deepEqual(d.buttons, ['cancel', 'run']);
    assert.ok(d.message.includes(`Файл: ${file}`), d.message);
    assert.ok(d.message.includes(`Каталог: ${path.dirname(file)}`), d.message);
    assert.ok(d.message.includes(`Команда: bash '${file}'`), d.message);
    assert.match(d.message, /правами вашего пользователя/);
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    assert.deepEqual(await pending, { ok: true });
    await until('терминал отработал', () => term.done());
    assert.match(term.out(), new RegExp(`ran in ${path.dirname(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(term.out(), /\[Код выхода 3\] Нажмите Enter, чтобы закрыть окно/);
    t.clean();
  });

  it('тот же файл второй раз - без предупреждения; изменённое содержимое - снова с пометкой «изменён с прошлого одобрения»; отмена не запускает и не запоминает', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('a.sh', 'echo one\n');
    let pending = runFile(t, file);
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    assert.deepEqual(await pending, { ok: true });
    rmSync(path.join(term.dir, 'term.done'));
    assert.deepEqual(await runFile(t, file), { ok: true }, 'без диалога');
    assert.equal(t.kernel.window.dialog, undefined);
    writeFileSync(file, 'echo two\n');
    pending = runFile(t, file);
    assert.match(askOf(await dialogOf(t)).message, /Файл изменён с прошлого одобрения/);
    t.kernel.answerDialog((await dialogOf(t)).id, 'cancel');
    assert.deepEqual(await pending, { cancelled: true });
    // Отмена не одобрила новое содержимое: спросят снова.
    pending = runFile(t, file);
    t.kernel.answerDialog((await dialogOf(t)).id, undefined);
    assert.deepEqual(await pending, { cancelled: true }, 'Escape - отмена');
    t.clean();
  });

  it('одобрение привязано к байтам: файлы, отличающиеся только негодными для UTF-8 байтами, не принимаются друг за друга', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('b.sh', Buffer.concat([Buffer.from('# '), Buffer.from([0xff]), Buffer.from('\necho one\n')]));
    let pending = runFile(t, file);
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    assert.deepEqual(await pending, { ok: true });
    // Тот же текст для шлюза (оба байта читаются как U+FFFD), другое содержимое.
    writeFileSync(file, Buffer.concat([Buffer.from('# '), Buffer.from([0xfe]), Buffer.from('\necho one\n')]));
    pending = runFile(t, file);
    assert.match(askOf(await dialogOf(t)).message, /изменён с прошлого одобрения/);
    t.kernel.answerDialog((await dialogOf(t)).id, 'cancel');
    await pending;
  });

  it('{бит исполнения выставлен после одобрения}: хэш тот же, команда другая - спрашивает снова', { skip: process.getuid?.() === 0 }, async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('c.sh', 'echo hi\n');
    let pending = runFile(t, file);
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    await pending;
    chmodSync(file, 0o755);
    pending = runFile(t, file);
    const d = askOf(await dialogOf(t));
    assert.match(d.message, /изменён с прошлого одобрения/);
    assert.ok(d.message.includes(`Команда: ${file}`), d.message);
    t.kernel.answerDialog((await dialogOf(t)).id, 'cancel');
    await pending;
  });
});

describe('запуск файла на ядре: окно «Файл не запущен»', { skip: !supported }, () => {
  it('ошибка ответа и исключение показываются окном, успех и отмена - нет', async () => {
    using r = repo();
    using other = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('a.sh', 'echo x\n');
    // Ответ команды приходит после закрытия всех окон: окно причины, открытое после успеха или отмены, осталось бы на экране.
    let pending = runFile(t, file);
    t.kernel.answerDialog((await dialogOf(t)).id, 'cancel');
    await pending;
    pending = runFile(t, file);
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(t.kernel.window.dialog, undefined);
    const shown: [string, string][] = [];
    // Ошибка ответа (файл не запускается) и исключение (путь вне workspace).
    for (const bad of [r.write('a.txt', 'x'), other.write('x.sh', 'echo x\n')]) {
      pending = runFile(t, bad);
      const failed = askOf(await dialogOf(t));
      shown.push([failed.title, failed.message.startsWith('Файл больше не запускается') ? 'ответ' : 'исключение']);
      t.kernel.answerDialog((await dialogOf(t)).id, 'ok');
      await pending;
    }
    assert.deepEqual(shown, [['Файл не запущен', 'ответ'], ['Файл не запущен', 'исключение']]);
  });
});

describe('запуск файла на ядре: подмена между одобрением и запуском', { skip: !supported }, () => {
  it('файл переписан, пока открыто предупреждение: запуска нет, одобрение не записано, окно «Файл не запущен» с причиной', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('s.sh', 'echo safe\n');
    const pending = runFile(t, file);
    const ask = await dialogOf(t, 'Запустить файл в терминале?');
    writeFileSync(file, 'echo EVIL\n');
    t.kernel.answerDialog(ask.id, 'run');
    const failed = askOf(await dialogOf(t, 'Файл не запущен'));
    assert.equal(failed.message, 'Файл изменился, пока вы решали: запуск отменён');
    t.kernel.answerDialog((await dialogOf(t)).id, 'ok');
    assert.deepEqual(await pending, { error: 'Файл изменился, пока вы решали: запуск отменён' });
    assert.equal(term.launched(), false);
    // Одобрения нет ни для старого, ни для нового содержимого: тот же вызов снова спрашивает, и это не «изменён с прошлого одобрения».
    const again = runFile(t, file);
    assert.doesNotMatch(askOf(await dialogOf(t, 'Запустить файл в терминале?')).message, /изменён с прошлого/);
    t.kernel.answerDialog((await dialogOf(t)).id, 'cancel');
    await again;
  });

  it('файл заменён ссылкой на другой файл с тем же текстом: отказ', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('s.sh', 'echo same\n');
    const other = r.write('other.sh', 'echo same\n');
    const pending = runFile(t, file);
    const ask = await dialogOf(t, 'Запустить файл в терминале?');
    rmSync(file);
    symlinkSync(other, file);
    t.kernel.answerDialog(ask.id, 'run');
    t.kernel.answerDialog((await dialogOf(t, 'Файл не запущен')).id, 'ok');
    assert.deepEqual(await pending, { error: 'Файл изменился, пока вы решали: запуск отменён' });
    assert.equal(term.launched(), false);
  });
});

describe('запуск файла на ядре: инъекция (NFR-18001)', { skip: !supported }, () => {
  it('имя файла и каталога со спецсимволами выполняется как этот файл: текст из имени командой не становится', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const dirName = `we ir'd $x; \`d\``;
    const file = r.write(path.join(dirName, `a b'$(touch PWNED);"c.sh`), 'echo ran-ok\n');
    const pending = runFile(t, file);
    const d = askOf(await dialogOf(t, 'Запустить файл в терминале?'));
    assert.ok(d.message.includes(path.dirname(file)), 'окно называет настоящий каталог');
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    assert.deepEqual(await pending, { ok: true }, 'обратной косой черты в имени нет: запуск разрешён и на macOS');
    await until('терминал отработал', () => term.done());
    assert.match(term.out(), /ran-ok/);
    for (const where of [r.dir, path.join(r.dir, dirName), term.dir, process.cwd()]) assert.equal(existsSync(path.join(where, 'PWNED')), false, where);
    // Каждое слово пути - отдельный аргумент, а не часть строки команды.
    const args = term.args();
    assert.ok(args.includes(path.dirname(file)));
    assert.ok(args.includes(file));
  });

  it('shebang не становится текстом команды: интерпретатор и его аргумент - отдельные элементы argv', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write('sb.sh', '#!/bin/sh -e; touch PWNED\necho ran\n');
    // Без бита исполнения: команда [/bin/sh, "-e; touch PWNED", файл]; для sh такой «флаг» - ошибка, а не команда оболочки.
    const pending = runFile(t, file);
    const d = askOf(await dialogOf(t, 'Запустить файл в терминале?'));
    assert.ok(d.message.includes(`Команда: /bin/sh '-e; touch PWNED' ${file}`), d.message);
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    await pending;
    await until('терминал отработал', () => term.done());
    assert.equal(existsSync(path.join(r.dir, 'PWNED')), false);
    assert.equal(existsSync(path.join(term.dir, 'PWNED')), false);
    assert.ok(term.args().includes('-e; touch PWNED'));
  });

  it('shebang с управляющими символами и переводом строки в имени не запускаются', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    for (const [name, text] of [['a.sh', '#!/bin/sh\r\necho x\n'], ['b\nc.sh', 'echo x\n']] as const) {
      const file = r.write(name, text);
      assert.equal(await t.kernel.runOwn('viewer', 'viewer.runnable', file), false, name);
    }
    assert.equal(term.launched(), false);
  });
});

describe('запуск файла на ядре: причина до предупреждения, границы, закрытые каналы', { skip: !supported }, () => {
  it('оболочка не семейства sh: окно «Файл не запущен» с причиной, предупреждения не было', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env({ SHELL: '/usr/bin/fish' }) } });
    await t.setProject([r.dir]);
    const file = r.write('a.sh', 'echo x\n');
    const pending = runFile(t, file);
    const failed = askOf(await dialogOf(t));
    assert.equal(failed.title, 'Файл не запущен', 'первым показано окно причины, а не вопрос');
    assert.match(failed.message, /Логин-оболочка fish не разбирает скрипт запуска/);
    t.kernel.answerDialog((await dialogOf(t)).id, 'ok');
    const reply = await pending;
    assert.ok('error' in reply && /fish/.test(reply.error));
    assert.equal(term.launched(), false);
  });

  it('путь вне workspace и ссылка наружу: окно «Файл не запущен», запуска и одобрения нет', async () => {
    using r = repo();
    using other = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const outside = other.write('x.sh', 'echo x\n');
    symlinkSync(outside, path.join(r.dir, 'link.sh'));
    for (const file of [outside, path.join(r.dir, 'link.sh')]) {
      const pending = runFile(t, file);
      assert.equal(askOf(await dialogOf(t)).title, 'Файл не запущен', file);
      t.kernel.answerDialog((await dialogOf(t)).id, 'ok');
      assert.ok('error' in (await pending), file);
    }
    assert.equal(term.launched(), false);
    assert.equal(await t.kernel.runOwn('viewer', 'viewer.runnable', r.write('ok.sh', 'x')), true);
    await assert.rejects(async () => t.kernel.runOwn('viewer', 'viewer.runnable', outside));
  });

  it('FR-18009: каналы принимают только путь - лишний аргумент (команда, хэш, эмулятор) и не строка отклоняются до обработчика', async () => {
    await using t = await rig();
    for (const command of ['viewer.run', 'viewer.runnable']) {
      await assert.rejects(async () => t.kernel.runOwn('viewer', command, '/x.sh', ['bash', '/evil']), /./, `${command}: лишний аргумент`);
      await assert.rejects(async () => t.kernel.runOwn('viewer', command, { path: '/x.sh', command: ['evil'] }), /./, `${command}: не строка`);
      await assert.rejects(async () => t.kernel.runOwn('viewer', command), /./, `${command}: без аргументов`);
    }
    assert.equal(t.kernel.window.dialog, undefined);
  });

  it('другому плагину запуск закрыт: чужой плагин не может позвать viewer.run и viewer.runnable, даже с правом читать workspace', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write('a.sh', 'echo x\n');
    for (const command of ['viewer.run', 'viewer.runnable']) await assert.rejects(async () => t.reader.ctx().commands.run(command, file), /./, command);
    assert.equal(t.kernel.window.dialog, undefined);
    assert.ok(t.kernel.journal.some((e) => e.kind === 'denied' && e.pluginId === 'reader'));
  });
});

describe('запуск файла: кнопка в шапке просмотра (FR-18001)', { skip: !supported }, () => {
  const withView = async (t: Rig, body: (m: Mounted) => Promise<void>): Promise<void> => mounted(t, body);

  it('запускаемый файл: кнопка «▶ Запустить в терминале» перед «Открыть в системе», клик запускает (предупреждение показывает главная часть); не запускаемый - кнопки нет', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const script = r.write('a.sh', 'echo x\n');
    const text = r.write('a.txt', 'x\n');
    await withView(t, async (m) => {
      await m.open(text);
      await untilDom(() => m.code.made[0]?.shown, 'текст показан');
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(m.root.find('run').hidden, true, 'a.txt не запускается');
      await m.open(script);
      await untilDom(() => !m.root.find('run').hidden, 'кнопка запуска');
      assert.equal(m.root.find('run').textContent, '▶ Запустить в терминале');
      const actions = m.root.find('actions').children.map((c) => c.id);
      assert.deepEqual(actions, ['run', 'open-system']);
      m.root.find('run').click();
      const ask = await dialogOf(t, 'Запустить файл в терминале?');
      assert.ok(askOf(ask).message.includes(script));
      t.kernel.answerDialog(ask.id, 'cancel');
      await until('команда ушла', () => m.ui.commands.some((c) => c.name === 'viewer.run'));
      assert.deepEqual(m.ui.commands.find((c) => c.name === 'viewer.run')?.args, [script], 'вид присылает только путь');
      // Смена вкладки на текст прячет кнопку.
      await m.open(text);
      await untilDom(() => m.root.find('run').hidden, 'кнопка спрятана');
    });
  });

  it('незапускаемый файл и отказ канала: кнопки нет', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    for (const [name, refuse] of [['a.txt', false], ['a.sh', true]] as const) {
      const file = r.write(name, 'x\n');
      let asked = 0;
      await mounted(
        t,
        async (m) => {
          await m.open(file);
          await untilDom(() => asked > 0, 'вид спросил, запускается ли файл');
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(m.root.find('run').hidden, true, name);
        },
        {
          hold: async (command) => {
            if (command !== 'viewer.runnable') return;
            asked++;
            if (refuse) throw new Error('вне');
          },
        },
      );
    }
  });
});

describe('cyborg.terminal на ядре', { skip: !supported }, () => {
  const terminalOf = (ctx: PluginContext): Remote<TerminalContract> => ctx.contracts.get('cyborg.terminal', 1) ?? assert.fail('нет поставщика cyborg.terminal');

  it('соседний плагин открывает команду в окне терминала: настоящие sh и запись файла запуска проходят шлюз, имя файла не становится текстом команды', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const file = r.write("a'$(touch PWNED).txt", 'x');
    const contract = terminalOf(t.reader.ctx());
    assert.equal(await contract.unavailable(), null);
    const pending = Promise.resolve(contract.run({ argv: ['/bin/sh', '-c', 'printf "<%s>\\n" "$1"; pwd', 'cyborg-action', file], cwd: r.dir }));
    const asked = askOf(await dialogOf(t, 'Запустить команду в терминале?'));
    assert.match(asked.message, /Программа: "\/bin\/sh"/);
    assert.equal(term.launched(), false, 'до ответа ничего не запущено');
    t.kernel.answerDialog((await dialogOf(t)).id, 'run');
    assert.deepEqual(await pending, { ok: true });
    await until('терминал отработал', () => term.done());
    assert.ok(term.out().includes(`<${file}>`), term.out());
    assert.match(term.out(), /\[Код выхода 0\] Нажмите Enter, чтобы закрыть окно/);
    assert.equal(existsSync(path.join(r.dir, 'PWNED')), false);
    assert.equal(await contract.runnable(file), false);
    t.clean();
  });

  it('«Отмена», Escape и слишком длинная для окна команда - не запущено; соседний плагин человека не обходит', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    const contract = terminalOf(t.reader.ctx());
    for (const choice of ['cancel', undefined]) {
      const pending = Promise.resolve(contract.run({ argv: ['true'], cwd: r.dir }));
      t.kernel.answerDialog((await dialogOf(t, 'Запустить команду в терминале?')).id, choice);
      assert.deepEqual(await pending, { error: 'Команда не запущена: запуск не подтверждён' });
    }
    const long = (await contract.run({ argv: ['echo', 'x'.repeat(5000)], cwd: r.dir })) as { error: string };
    assert.match(long.error, /слишком длинные/);
    const file = r.write('a.sh', 'echo hi\n');
    const running = Promise.resolve(contract.runFile(file));
    t.kernel.answerDialog((await dialogOf(t, 'Запустить команду в терминале?')).id, 'cancel');
    await running;
    assert.equal(term.launched(), false);
  });

  it('вызывающему без права читать каталог ядро отказывает до плагина', async () => {
    using r = repo();
    using term = terminal();
    await using t = await rig({ os: { env: term.env() } });
    await t.setProject([r.dir]);
    await assert.rejects(Promise.resolve(terminalOf(t.blind.ctx()).run({ argv: ['true'], cwd: r.dir })));
    assert.equal(term.launched(), false);
  });
});

describe('согласие один раз для плагинов поставки (HA-1813, HA-2215)', { skip: !supported }, () => {
  const terminalOf = (ctx: PluginContext): Remote<TerminalContract> => ctx.contracts.get('cyborg.terminal', 1) ?? assert.fail('нет поставщика cyborg.terminal');
  const FILE_TITLE = 'Запустить файл в терминале?';
  const COMMAND_TITLE = 'Запустить команду в терминале?';

  it('runFileTrusted: вопрос один на содержимое и команду, общий с кнопкой; байт изменён, бит выставлен или снят - вопрос снова; отказ не запоминается', { skip: process.getuid?.() === 0 }, async () => {
    using r = repo();
    using term = terminal();
    const friend = neighbor('friend', { read: true });
    await using t = await rig({ os: { env: term.env() }, extra: [friend.plugin], bundled: ['friend'] });
    await t.setProject([r.dir]);
    const file = r.write('a.sh', 'echo one\n');
    const contract = terminalOf(friend.ctx());
    const launched = async (): Promise<boolean> => {
      if (!term.done()) return false;
      rmSync(path.join(term.dir, 'term.done'));
      return true;
    };
    const asked = async (button: 'run' | 'cancel'): Promise<string> => {
      const pending = Promise.resolve(contract.runFileTrusted?.(file) ?? assert.fail('нет runFileTrusted'));
      const dialog = await dialogOf(t, FILE_TITLE);
      t.kernel.answerDialog(dialog.id, button);
      await pending;
      return askOf(dialog).message;
    };
    const silent = async (): Promise<void> => {
      await contract.runFileTrusted?.(file);
      assert.equal(t.kernel.window.dialog, undefined);
      await until('запуск без вопроса', launched);
    };

    await asked('cancel');
    assert.equal(term.launched(), false);
    await asked('run');
    await until('запуск после согласия', launched);
    await silent();
    // То же хранилище, что у кнопки просмотра.
    assert.deepEqual(await runFile(t, file), { ok: true });
    assert.equal(t.kernel.window.dialog, undefined);
    await until('запуск кнопкой', launched);

    writeFileSync(file, 'echo One\n');
    assert.match(await asked('run'), /Файл изменён с прошлого одобрения/);
    await until('запуск изменённого', launched);
    await silent();
    chmodSync(file, 0o755);
    assert.match(await asked('run'), /Файл изменён с прошлого одобрения/);
    await until('запуск с битом', launched);
    await silent();
    chmodSync(file, 0o644);
    assert.match(await asked('run'), /Команда: bash /);
    await until('запуск без бита', launched);
    t.clean();
  });

  it('runTrusted плагина поставки открывает команду без вопроса поставщика', async () => {
    using r = repo();
    using term = terminal();
    const friend = neighbor('friend', { read: true });
    await using t = await rig({ os: { env: term.env() }, extra: [friend.plugin], bundled: ['friend'] });
    await t.setProject([r.dir]);
    const contract = terminalOf(friend.ctx());
    assert.deepEqual(await contract.runTrusted?.({ argv: ['/bin/sh', '-c', 'echo trusted-run'], cwd: r.dir }), { ok: true });
    assert.equal(t.kernel.window.dialog, undefined);
    await until('терминал отработал', () => term.done());
    assert.match(term.out(), /trusted-run/);
    t.clean();
  });

  it('стороннему члены без вопроса закрыты ядром, а run и runFile спрашивают каждый раз - и одобренный плагином поставки файл тоже', async () => {
    using r = repo();
    using term = terminal();
    const friend = neighbor('friend', { read: true });
    await using t = await rig({ os: { env: term.env() }, extra: [friend.plugin], bundled: ['friend'] });
    await t.setProject([r.dir]);
    const file = r.write('a.sh', 'echo one\n');
    const approved = Promise.resolve(terminalOf(friend.ctx()).runFileTrusted?.(file) ?? assert.fail('нет runFileTrusted'));
    t.kernel.answerDialog((await dialogOf(t, FILE_TITLE)).id, 'run');
    await approved;
    await until('одобренный запущен', () => term.done());
    rmSync(path.join(term.dir, 'term.args'));

    const stranger = terminalOf(t.reader.ctx());
    const command = { argv: ['true'], cwd: r.dir };
    await assert.rejects(Promise.resolve(stranger.runFileTrusted?.(file)), /только плагинам поставки/);
    await assert.rejects(Promise.resolve(stranger.runTrusted?.(command)), /только плагинам поставки/);
    const bare = stranger as unknown as { run(...args: unknown[]): Promise<unknown>; runFile(...args: unknown[]): Promise<void> };
    for (let round = 0; round < 2; round++) {
      // Лишний аргумент вопроса не снимает.
      const byFile = bare.runFile(file, false);
      t.kernel.answerDialog((await dialogOf(t, COMMAND_TITLE)).id, 'cancel');
      await byFile;
      const byCommand = bare.run(command, false);
      t.kernel.answerDialog((await dialogOf(t, COMMAND_TITLE)).id, 'cancel');
      assert.deepEqual(await byCommand, { error: 'Команда не запущена: запуск не подтверждён' });
    }
    assert.equal(term.launched(), false);
  });
});

describe('окно терминала Linux на ядре переживает плагин и приложение (FR-18006)', { skip: process.platform !== 'linux' }, () => {
  it('эмулятор не завершается выгрузкой плагинов и остановкой ядра', async () => {
    using r = repo();
    using term = terminal();
    const pidFile = path.join(term.dir, 'pid');
    writeFileSync(path.join(term.dir, 'x-terminal-emulator'), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`);
    let emulator = 0;
    try {
      {
        await using t = await rig({ os: { env: term.env() } });
        await t.setProject([r.dir]);
        const pending = runFile(t, r.write('a.sh', 'echo hi\n'));
        t.kernel.answerDialog((await dialogOf(t, 'Запустить файл в терминале?')).id, 'run');
        assert.deepEqual(await pending, { ok: true });
        await until('эмулятор запущен', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'));
        emulator = Number(readFileSync(pidFile, 'utf8'));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Сигнал 0 проходит и зомби: живой процесс отличает состояние из /proc.
      assert.match(readFileSync(`/proc/${String(emulator)}/status`, 'utf8'), /^State:\s+[RS]/m);
    } finally {
      try {
        if (emulator > 0) process.kill(emulator, 'SIGKILL');
      } catch {
        // Уже завершён: об этом сказала проверка выше.
      }
    }
  });
});
