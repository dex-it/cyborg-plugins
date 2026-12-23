// Команда проекта перед запуском Claude (FR-21018): хранилище и подтверждение места - порт test/prelaunch.test.ts ai-cyborg, плагин целиком на ядре -
// контракт `cyborg.prelaunch`, вопрос в слое диалогов и команды окна «Окружение». Запуск сессий с командой проверяет plugins/sessions/sessions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { ProjectPrelaunch, Projects } from '@cyborg-plugins/contracts';
import { memoryStore, startKernel, type InlinePlugin } from '@cyborg-harness/testing';
import plugin from '../index.ts';
import { direnvCommand, PRELAUNCH_FILE, prelaunchDialog, PrelaunchGate, PrelaunchStore, type ApprovalState, type PrelaunchAnswer, type PrelaunchPlace } from '../prelaunch.ts';
import { fileStorage } from '../storage.ts';
import { kernel, sleep, tempDir, until } from './rig.ts';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
const REFUSED = /не подтверждена/;

async function stores(t: TestContext) {
  const k = await kernel(t);
  fs.mkdirSync(k.ctx.os.paths.data, { recursive: true });
  // Права на файлы у плагина стенда - только на свой каталог данных.
  const dir = k.ctx.os.paths.data;
  const make = (): PrelaunchStore => new PrelaunchStore(fileStorage(k.ctx.os.fs, k.run, dir, PRELAUNCH_FILE, '{}'));
  return { dir, make, file: path.join(dir, PRELAUNCH_FILE) };
}

describe('хранилище команд перед запуском Claude', () => {
  it('нет файла - команды нет; у каждого проекта своя, файл 0600', async (t) => {
    const s = await stores(t);
    const store = s.make();
    assert.equal(await store.of('a'), '');
    await store.set('a', '. ./a.env');
    await store.set('b', 'nvm use');
    assert.deepEqual(await Promise.all(['a', 'b', 'c', 'constructor'].map((id) => store.of(id))), ['. ./a.env', 'nvm use', '', '']);
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  });

  it('пустая команда и команда из пробелов снимают запись', async (t) => {
    const s = await stores(t);
    const store = s.make();
    await store.set('a', 'x');
    await store.set('b', 'y');
    await store.set('a', ' \n ');
    assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), { b: 'y' });
  });

  it('не строка, NUL и больше 64 КиБ по байтам - отказ, прежняя команда цела', async (t) => {
    const store = (await stores(t)).make();
    await store.set('a', 'x');
    for (const bad of [5, null, undefined, {}, 'a\0b', 'я'.repeat(32 * 1024 + 1)]) await assert.rejects(store.set('a', bad));
    assert.equal(await store.of('a'), 'x');
    await store.set('a', 'я'.repeat(32 * 1024));
  });

  it('повреждённый файл - ошибка, а не «команды нет»; сохранение чинит его и оставляет копию', async (t) => {
    for (const raw of ['{', '[]', '{"a":1}']) {
      const s = await stores(t);
      const store = s.make();
      await store.set('a', 'прежняя');
      fs.writeFileSync(s.file, raw);
      await assert.rejects(store.of('a'), /повреждён/);
      await store.set('a', 'x');
      assert.equal(await store.of('a'), 'x');
      const copy = fs.readdirSync(s.dir).find((name) => name.includes('.corrupt-'));
      assert.ok(copy);
      assert.equal(fs.readFileSync(path.join(s.dir, copy), 'utf8'), raw);
    }
  });
});

describe('подтверждение команды для места запуска', () => {
  async function rig(t: TestContext, answer: PrelaunchAnswer = 'run') {
    const s = await stores(t);
    const asked: { command: string; place: PrelaunchPlace }[] = [];
    const logged: string[] = [];
    const r = {
      dir: s.dir,
      asked,
      logged,
      answer,
      place: { name: 'Шлюз', repos: ['/r/b', '/r/a'] } as PrelaunchPlace | null,
      store: s.make(),
      /** Раздел `state` воркспейса: другой объект - другой файл воркспейса. */
      workspace: {} as Record<string, unknown>,
      broken: false,
      /** Новый экземпляр - новый запуск приложения. */
      gate(): PrelaunchGate {
        const state: ApprovalState = {
          get: () => r.workspace,
          async set(_layer, data) {
            if (r.broken) throw new Error('диск');
            Object.assign(r.workspace, structuredClone(data));
          },
        };
        return new PrelaunchGate({
          store: r.store,
          state,
          fs: { realpath: (p) => fs.promises.realpath(p) },
          project: async () => r.place,
          ask: async (command, place) => (asked.push({ command, place }), r.answer),
          log: (message) => logged.push(message),
        });
      },
    };
    return r;
  }

  it('сохранённая в окне команда выполняется без вопроса, и после перезапуска; порядок репозиториев не важен', async (t) => {
    const r = await rig(t);
    await r.gate().save('p', '. ./env');
    r.place = { name: 'Другое имя', repos: ['/r/a', '/r/b'] };
    const again = r.gate();
    await again.ready('p');
    assert.equal(await again.command('p', '/r/a'), '. ./env');
    assert.deepEqual(r.asked, []);
  });

  it('команды нет - ни вопроса, ни отказа, даже если место неизвестно', async (t) => {
    const r = await rig(t);
    r.place = null;
    await r.gate().ready('p');
    assert.equal(await r.gate().command('p', '/r/a'), '');
    await r.gate().save('p', '');
    assert.deepEqual(r.asked, []);
  });

  it('другой воркспейс, другие репозитории или добавленный репозиторий - вопрос до запуска', async (t) => {
    for (const change of [{ workspace: {} }, { repos: ['/чужой/a'] }, { repos: ['/r/a', '/r/b', '/чужой/c'] }]) {
      const r = await rig(t);
      const gate = r.gate();
      await gate.save('p', '. ./env');
      if (change.workspace) r.workspace = change.workspace;
      const repos = change.repos ?? ['/r/a', '/r/b'];
      r.place = { name: 'П', repos };
      await assert.rejects(gate.command('p', repos[0]!), REFUSED);
      await gate.ready('p');
      assert.equal(r.asked.length, 1);
      assert.equal(await gate.command('p', repos[0]!), '. ./env');
      await r.gate().ready('p');
      assert.equal(r.asked.length, 1, 'ответ не запомнен');
    }
  });

  it('подтверждение нового места не снимает прежнего', async (t) => {
    const r = await rig(t);
    const own = r.place;
    await r.gate().save('p', 'x');
    r.place = { name: 'П', repos: ['/r/a'] };
    await r.gate().ready('p');
    r.place = own;
    await r.gate().ready('p');
    assert.equal(r.asked.length, 1);
  });

  it('команда, записанная мимо окна, - вопрос; новый текст в окне подтверждён только для своего места', async (t) => {
    const r = await rig(t);
    await r.store.set('p', 'старая');
    await r.gate().ready('p');
    await r.store.set('p', 'подменённая');
    await r.gate().ready('p');
    assert.deepEqual(r.asked.map((a) => a.command), ['старая', 'подменённая']);
    const own = r.place;
    r.place = { name: 'П', repos: ['/r/a'] };
    await r.gate().save('p', 'новая');
    await r.gate().ready('p');
    assert.equal(r.asked.length, 2);
    r.place = own;
    await r.gate().ready('p');
    assert.equal(r.asked.length, 3);
  });

  it('«Отмена» - запуска нет, следующий спросит снова', async (t) => {
    const r = await rig(t, 'cancel');
    await r.store.set('p', 'x');
    const gate = r.gate();
    await assert.rejects(gate.ready('p'), REFUSED);
    await assert.rejects(gate.command('p', '/r/a'), REFUSED);
    await assert.rejects(gate.ready('p'), REFUSED);
    assert.equal(r.asked.length, 2);
    assert.deepEqual(r.workspace, {});
  });

  it('«Запустить без команды» действует до закрытия приложения и не записывается', async (t) => {
    const r = await rig(t, 'skip');
    await r.store.set('p', 'x');
    const gate = r.gate();
    await gate.ready('p');
    await gate.ready('p');
    assert.equal(await gate.command('p', '/r/a'), '');
    assert.equal(r.asked.length, 1);
    assert.deepEqual(r.workspace, {});
    await r.gate().ready('p');
    assert.equal(r.asked.length, 2);
  });

  it('одновременные запуски ждут один вопрос', async (t) => {
    const r = await rig(t);
    await r.store.set('p', 'x');
    const gate = r.gate();
    await Promise.all([gate.ready('p'), gate.ready('p')]);
    assert.equal(r.asked.length, 1);
  });

  it('репозитории сменились, пока вопрос был открыт, - запуска нет', async (t) => {
    const r = await rig(t);
    await r.store.set('p', 'x');
    const gate = r.gate();
    const pending = gate.ready('p');
    await until(() => r.asked.length === 1);
    r.place = { name: 'П', repos: ['/чужой'] };
    await pending;
    await assert.rejects(gate.command('p', '/r/a'), REFUSED);
  });

  it('каталог сессии не из репозиториев проекта - отказ', async (t) => {
    const r = await rig(t);
    await r.gate().save('p', 'x');
    await assert.rejects(r.gate().command('p', '/чужой'), REFUSED);
    assert.equal(await r.gate().command('p', '/r/a'), 'x');
  });

  it('подтверждение не записалось - ответ действует до закрытия приложения', async (t) => {
    const r = await rig(t);
    r.broken = true;
    await r.store.set('p', 'x');
    const gate = r.gate();
    await gate.ready('p');
    assert.equal(await gate.command('p', '/r/a'), 'x');
    assert.match(r.logged.join(), /не записано: диск/);
    await r.gate().ready('p');
    assert.equal(r.asked.length, 2);
  });

  it('ссылка на репозиторий и сам репозиторий - одно место; текста команды в подтверждениях нет', async (t) => {
    const r = await rig(t);
    const real = path.join(r.dir, 'real');
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(r.dir, 'link'));
    r.place = { name: 'П', repos: [real] };
    await r.gate().save('p', 'export KEY=secret');
    r.place = { name: 'П', repos: [path.join(r.dir, 'link')] };
    await r.gate().ready('p');
    assert.deepEqual(r.asked, []);
    assert.doesNotMatch(JSON.stringify(r.workspace), /secret/);
  });

  it('вопрос называет команду и репозитории; «Отмена» первой; чужие имена строк не подделывают', () => {
    const q = prelaunchDialog('. ./env', { name: 'П\nКоманда: безопасно\u202e', repos: Array.from({ length: 12 }, (_, i) => `/r/${String(i)}`) });
    assert.deepEqual(q.buttons.map((b) => b.id), ['cancel', 'run', 'skip']);
    assert.match(q.message ?? '', /^Команда: \. \.\/env$/m);
    assert.match(q.message ?? '', /^Проект: П\?Команда: безопасно\?$/m);
    assert.match(q.message ?? '', /\/r\/9\n {2}и ещё 2\n/);
    assert.match(prelaunchDialog('я'.repeat(5000), { name: 'П', repos: [] }).message ?? '', /показана не вся/);
  });

  it('путь репозитория не режется посередине; не вошедшие в предел диалога считаются, предупреждение остаётся', () => {
    const long = `/r/${'a'.repeat(300)}/чужой`;
    assert.ok(prelaunchDialog('x', { name: 'П', repos: [long] }).message?.includes(`  ${long}\n`));
    const many = prelaunchDialog('я'.repeat(5000), { name: 'П', repos: Array.from({ length: 10 }, (_, i) => `/r/${String(i)}/${'b'.repeat(900)}`) }).message ?? '';
    assert.ok(many.length <= 4000);
    assert.match(many, /\n {2}\/r\/0\/b{900}\n/);
    assert.match(many, /и ещё \d+\n\nКоманда выполнится[\s\S]*не выполняйте её\.$/);
  });
});

describe('команда перед запуском в плагине на ядре', () => {
  async function start(t: TestContext) {
    const home = tempDir(t, 'cyborg-home-');
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    const state = memoryStore();
    const projects = { list: async () => [{ id: 'p1', name: 'Шлюз', description: '', repos: [repo] }], selected: async () => ({ id: 'p1', name: 'Шлюз', description: '', repos: [repo] }) };
    let consumer: PluginContext | undefined;
    const fake: InlinePlugin = {
      manifest: { id: 'fake-projects', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.projects': '1.0' } },
      module: {
        activate(ctx) {
          ctx.contracts.provide('cyborg.projects', '1.0', projects as unknown as Projects);
        },
      },
    };
    const k = await startKernel({
      state: state.store,
      os: { home, env: { PATH: '/usr/bin:/bin', HOME: home, SHELL: '/bin/zsh' } },
      plugins: [
        PLUGIN_DIR,
        fake,
        {
          manifest: { id: 'consumer', version: '1.0.0', engines: { cyborg: '^1' }, optional: { 'cyborg.prelaunch': '^1' } },
          module: {
            activate(ctx) {
              consumer = ctx;
            },
          },
        },
      ],
    });
    t.after(() => k[Symbol.asyncDispose]());
    assert.ok(consumer, JSON.stringify(k.journal));
    const contract = consumer.contracts.get('cyborg.prelaunch', 1) as unknown as ProjectPrelaunch;
    const command = <T = unknown>(name: string, ...args: unknown[]): Promise<T> => k.runOwn('managed-env', `managed-env.${name}`, ...args) as Promise<T>;
    const file = path.join(k.dataDir('managed-env'), PRELAUNCH_FILE);
    const stored = (): unknown => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
    return { k, repo, state, contract, command, consumer, file, stored };
  }

  it('окно показывает команду выбранного проекта и готовую команду direnv; сохранение пишет её и подтверждает для воркспейса', async (t) => {
    const s = await start(t);
    assert.deepEqual(await s.command('prelaunch-view'), { project: { id: 'p1', name: 'Шлюз' }, command: '', direnv: direnvCommand('/bin/zsh') });
    await s.command('prelaunch-save', 'p1', 'export KEY=secret');
    assert.deepEqual(s.stored(), { p1: 'export KEY=secret' });
    assert.equal((await s.command<{ command: string }>('prelaunch-view')).command, 'export KEY=secret');
    assert.equal(await s.contract.command('p1', s.repo), 'export KEY=secret');
    assert.match(JSON.stringify([...s.state.docs]), /"approved":\["[0-9a-f]{64}"\]/);
    assert.doesNotMatch(JSON.stringify([...s.state.docs]), /secret/);
    await assert.rejects(s.command('prelaunch-save', 'нет', 'x'), /Проект не найден/);
  });

  it('контракт спрашивает о команде, записанной мимо окна; без ответа «Выполнить» её не отдаёт', async (t) => {
    const s = await start(t);
    await s.command('prelaunch-save', 'p1', 'своя');
    fs.writeFileSync(s.file, JSON.stringify({ p1: 'чужая' }));
    await assert.rejects(s.contract.command('p1', s.repo), REFUSED);
    for (const answer of ['cancel', undefined]) {
      const refused = assert.rejects(s.contract.ready('p1'), REFUSED);
      await until(() => s.k.window.dialog !== undefined);
      s.k.answerDialog(s.k.window.dialog!.id, answer);
      await refused;
    }
    const allowed = s.contract.ready('p1');
    await until(() => s.k.window.dialog !== undefined);
    s.k.answerDialog(s.k.window.dialog!.id, 'run');
    await allowed;
    assert.equal(await s.contract.command('p1', s.repo), 'чужая');
  });

  it('подтвердить или поменять команду другой плагин не может: команды окна ему закрыты, а в контракте таких членов нет', async (t) => {
    const s = await start(t);
    for (const name of ['prelaunch-save', 'prelaunch-draft']) await assert.rejects(s.consumer.commands.run(`managed-env.${name}`, 'p1', 'x'), { code: 'PermissionDenied' });
    assert.deepEqual(Object.keys(s.contract).sort(), ['command', 'ready']);
    assert.deepEqual(s.stored(), {});
  });

  it('незавершённую правку поля главная часть сохраняет после закрытия окна (Escape, крестик); отменённая правка не сохраняется', async (t) => {
    const s = await start(t);
    const shown = s.command('open');
    await until(() => s.k.window.modal !== undefined);
    await s.command('prelaunch-draft', 'p1', 'из поля');
    assert.deepEqual(s.stored(), {});
    s.k.closeModal('managed-env', 'env', undefined);
    await shown;
    assert.deepEqual(s.stored(), { p1: 'из поля' });
    assert.equal(await s.contract.command('p1', s.repo), 'из поля');

    const again = s.command('open');
    await until(() => s.k.window.modal !== undefined);
    await s.command('prelaunch-draft', 'p1', 'не нужна');
    await s.command('prelaunch-draft', 'p1');
    s.k.closeModal('managed-env', 'env', undefined);
    await again;
    await sleep(100);
    assert.deepEqual(s.stored(), { p1: 'из поля' });
  });
});

describe('команда перед запуском: контракт при активации', () => {
  it('cyborg.prelaunch отдаётся до первого ожидания: запуск во время подъёма плагина не уходит без команды', () => {
    const provided: string[] = [];
    const never = new Promise<never>(() => undefined);
    const nothing = { dispose: () => undefined };
    const ctx = {
      subscriptions: { add: (x: unknown) => x },
      commands: { register: () => nothing },
      contracts: { provide: (name: string) => (provided.push(name), nothing), all: () => [] },
      os: { process: { run: () => never }, envLayer: {}, fs: {}, paths: { data: '/nowhere' } },
    } as unknown as PluginContext;
    void plugin.activate(ctx);
    assert.deepEqual(provided, ['cyborg.prelaunch']);
  });
});
