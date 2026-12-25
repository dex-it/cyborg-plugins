// Плагин целиком на настоящем ядре: слой доходит до чужих запусков (`process.run`, `pty`), запуски ждут вычисления при старте, значения выражений не попадают
// в файлы, журнал и аргументы, чужая правка файла подхватывается. Вместо test/child-env.test.ts и test/env-spawn.test.ts ai-cyborg: порядок слоёв и ожидание
// держит ядро (cyborg-harness#288), git, трекеры, claude, ssh и сессии запускаются плагинами этими же членами.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { ManagedEnvironment } from '@cyborg-plugins/contracts';
import { startKernel } from '@cyborg-harness/testing';
import type { EnvView } from '../env-vars.ts';
import { ID, expr, literal, selected, tempDir, until, type Def } from './rig.ts';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');
const SECRET = 'sk-ant-oat01-МОЙ-СЕКРЕТ';
const DUMP = 'printf "%s|%s|%s" "${ENVT_SET-нет}" "${ENVT_SECRET-нет}" "${LC_ENVT-нет}"';
// Чужой программе ядро даёт из окружения приложения только базовые имена (PATH, HOME, LC_* и другие): снятие проверяется на таком (LC_ENVT).
const rule = [{ program: '/bin/sh', args: ['-c'] }];

async function start(t: TestContext, defs: Def[] = [], app: Record<string, string> = {}) {
  const home = tempDir(t, 'cyborg-home-');
  const data = tempDir(t, 'cyborg-data-');
  const file = path.join(data, 'managed-env', 'env-vars.json');
  const write = (next: Def[]): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, vars: next.map((d) => ({ candidates: [], choice: { kind: 'untouched' }, ...d })) }), { mode: 0o600 });
  };
  if (defs.length) write(defs);
  let consumer: PluginContext | undefined;
  const kernel = await startKernel({
    os: { dataDir: data, home, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, SHELL: '/bin/sh', LC_ENVT: 'от приложения', ...app } },
    plugins: [
      PLUGIN_DIR,
      {
        manifest: { id: 'consumer', version: '1.0.0', engines: { cyborg: '^1' }, optional: { 'cyborg.env': '^1' }, permissions: { process: rule, pty: rule, env: ['ENVT_SET', 'LC_ENVT'] } },
        module: {
          activate(ctx) {
            consumer = ctx;
          },
        },
      },
    ],
  });
  t.after(() => kernel[Symbol.asyncDispose]());
  assert.ok(consumer, JSON.stringify(kernel.journal));
  const ctx = consumer;
  const run = async (): Promise<string> => {
    const res = await ctx.os.process?.run('/bin/sh', ['-c', DUMP]);
    return res?.stdout ?? '';
  };
  const contract = ctx.contracts.get('cyborg.env', 1) as unknown as ManagedEnvironment;
  const command = <T = unknown>(name: string, ...args: unknown[]): Promise<T> => kernel.runOwn('managed-env', `managed-env.${name}`, ...args) as Promise<T>;
  return { kernel, ctx, run, contract, command, file, data, write };
}

/** Все файлы каталога одной строкой. */
const everything = (dir: string): string =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n');

describe('managed-env на ядре', () => {
  it('выбранное получают программы другого плагина, снятое - нет: process.run, pty и env.get', async (t) => {
    const r = await start(t, [{ name: 'ENVT_SET', candidates: [literal(1, 'выбрано')] }]);
    assert.equal(await r.run(), 'нет|нет|от приложения');
    await r.command('select', 'ENVT_SET', ID(1));
    await r.command('unset', 'LC_ENVT');
    await until(async () => (await r.run()) === 'выбрано|нет|нет');
    await r.ctx.os.pty?.spawn({ program: '/bin/sh', args: ['-c', 'true'], cols: 80, rows: 24 });
    const spawned = r.kernel.pty.procs.at(-1)?.options.env;
    assert.equal(spawned?.ENVT_SET, 'выбрано');
    assert.equal(spawned?.LC_ENVT, undefined);
    assert.equal(await r.ctx.os.env?.get('ENVT_SET'), 'выбрано');
    assert.equal(await r.ctx.os.env?.get('LC_ENVT'), undefined);
    await r.command('untouch', 'LC_ENVT');
    await until(async () => (await r.run()) === 'выбрано|нет|от приложения');
  });

  // На этом держится пометка COLORTERM: ядро ставит свой `COLORTERM` под окружение, выбранный в «Окружении» сильнее.
  it('выбранный COLORTERM доходит до pty локальной сессии', async (t) => {
    const r = await start(t, [{ name: 'COLORTERM', candidates: [literal(1, '24bit')], choice: selected(1) }]);
    await r.ctx.os.pty?.spawn({ program: '/bin/sh', args: ['-c', 'true'], cols: 80, rows: 24 });
    assert.equal(r.kernel.pty.procs.at(-1)?.options.env.COLORTERM, '24bit');
  });

  it('запуск другого плагина ждёт вычисления выражений при старте', async (t) => {
    const gate = path.join(tempDir(t), 'gate');
    const r = await start(t, [{ name: 'ENVT_SECRET', candidates: [expr(1, `while [ ! -e '${gate}' ]; do sleep 0.05; done; echo готово`)], choice: selected(1) }]);
    assert.equal((await r.contract.snapshot()).starting, true);
    let answered = false;
    const pending = r.run().then((out) => ((answered = true), out));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(answered, false);
    fs.writeFileSync(gate, '');
    assert.equal(await pending, 'нет|готово|от приложения');
    assert.deepEqual(await r.contract.snapshot(), { set: { ENVT_SECRET: 'готово' }, unset: [], starting: false });
  });

  it('значение выражения не попадает в файлы, журнал и состояние окна; отметка устаревания его не хранит', async (t) => {
    const store = tempDir(t);
    fs.writeFileSync(path.join(store, 'secret'), SECRET);
    const r = await start(t, [{ name: 'ENVT_SECRET', candidates: [expr(1, `cat '${store}/secret'`)] }]);
    const stamp = await r.contract.stamp(false);
    assert.deepEqual(await r.command('select', 'ENVT_SECRET', ID(1)), { ok: true });
    await until(async () => (await r.run()) === `нет|${SECRET}|от приложения`);
    const view = await r.command<EnvView>('view');
    assert.equal(JSON.stringify(view).includes(SECRET), false);
    assert.equal(everything(r.data).includes(SECRET), false);
    assert.equal(JSON.stringify(r.kernel.journal).includes(SECRET), false);
    assert.deepEqual(await r.contract.stale(stamp), ['ENVT_SECRET']);
    assert.equal(JSON.stringify(stamp).includes(SECRET), false);
    assert.equal(await r.command('reveal', 'ENVT_SECRET'), SECRET);
    assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  });

  it('значение из вывода ошибки не уходит в журнал', async (t) => {
    const store = tempDir(t);
    fs.writeFileSync(path.join(store, 'secret'), SECRET);
    const r = await start(t, [{ name: 'ENVT_SECRET', candidates: [expr(1, `"$(cat '${store}/secret')"`)] }]);
    await r.command('select', 'ENVT_SECRET', ID(1));
    assert.equal(JSON.stringify(r.kernel.journal).includes(SECRET), false);
    assert.equal(JSON.stringify(await r.command('view')).includes(SECRET), false);
    assert.ok((await r.command<string>('failure-output', 'ENVT_SECRET')).includes(SECRET));
  });

  it('имена для подсказки - всё окружение приложения без значений', async (t) => {
    const r = await start(t, [], { ENVT_OTHER: 'x' });
    const names = await r.command<string[]>('names');
    assert.ok(names.includes('LC_ENVT') && names.includes('ENVT_OTHER'));
    assert.equal(names.join(' ').includes('от приложения'), false);
  });

  it('правка файла соседним окном подхватывается наблюдением за каталогом', async (t) => {
    const def: Def = { name: 'ENVT_SET', candidates: [literal(1, 'a'), literal(2, 'b')], choice: selected(1) };
    const r = await start(t, [def]);
    await until(async () => (await r.run()) === 'a|нет|от приложения');
    r.write([{ ...def, choice: selected(2) }]);
    // FSEvents на macOS запускается с задержкой и теряет событие сразу после watch: повторное касание файла даёт следующее.
    const touch = setInterval(() => fs.utimesSync(r.file, new Date(), new Date()), 300);
    t.after(() => clearInterval(touch));
    await until(async () => (await r.run()) === 'b|нет|от приложения');
  });

  it('пункт меню «Окружение…» с Ctrl/Cmd+Shift+E открывает окно', async (t) => {
    const r = await start(t);
    const item = r.kernel.menus.find((m) => m.pluginId === 'managed-env' && m.id === 'env');
    assert.equal(item?.title, 'Окружение…');
    assert.equal(item?.accelerator, 'CmdOrCtrl+Shift+E');
    const done = r.kernel.runMenuItem('managed-env', 'env');
    await until(() => !!r.kernel.window.modal);
    assert.equal(r.kernel.window.modal?.escape, 'view');
    r.kernel.closeModal('managed-env', 'env', undefined);
    await done;
  });
});
