import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { memorySecrets, memoryStore, startKernel, type InlinePlugin, type StartKernelOptions, type TestKernel } from '@cyborg-harness/testing';
import { delaySeconds, ITERATIONS, MAX_DELAY_SECONDS, parseRecord, validPin } from '../pin.ts';

const home = path.resolve(import.meta.dirname, '..');
const KEY = 'pin-lock/pin';
const CLOSED = [{ pluginId: 'pin-lock', hideNotifications: true }];

async function start(options: Omit<StartKernelOptions, 'plugins'> = {}, extra: InlinePlugin[] = []): Promise<TestKernel> {
  const kernel = await startKernel({ plugins: [home, ...extra], ...options });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'pin-lock' });
  return kernel;
}

async function until(what: string, ready: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!ready()) {
    assert.ok(Date.now() < end, `не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const record = (secrets: ReturnType<typeof memorySecrets>) => {
  const parsed = parseRecord(secrets.map.get(KEY) ?? '');
  assert.ok(parsed, 'записи PIN нет');
  return parsed;
};

describe('PIN и паузы', () => {
  it('формат: 4-64 символа без пробелов и управляющих', () => {
    assert.deepEqual(['1234', 'пароль-9', 'a'.repeat(64)].map(validPin), [true, true, true]);
    assert.deepEqual(['123', 'a'.repeat(65), '12 34', '12\n34', 1234, undefined].map(validPin), [false, false, false, false, false, false]);
  });

  it('пауза: три попытки без неё, дальше удваивается до предела', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map(delaySeconds), [0, 0, 5, 10, 20]);
    assert.equal(delaySeconds(60), MAX_DELAY_SECONDS);
  });

  it('битая и чужая запись не разбирается', () => {
    for (const text of ['', 'null', '{}', '[1]', '{"v":2,"salt":"a","hash":"b","iterations":1,"failures":0,"blockedUntil":0}', '{"v":1,"salt":"a","hash":"b","iterations":0,"failures":0,"blockedUntil":0}']) assert.equal(parseRecord(text), undefined, text);
  });
});

describe('плагин pin-lock', () => {
  it('проверка состава без замечаний; из прав - только замок окна', async () => {
    const report = await checkPlugin(home, { ignore: ['dist'] });
    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.permissions, ['может закрыть окно Cyborg']);
  });

  it('без PIN окно открыто, а команда замка не закрывает его и говорит почему', async () => {
    await using kernel = await start();
    assert.deepEqual(kernel.window.locks, []);
    assert.deepEqual(await kernel.run('pin-lock.status'), { pinSet: false, locked: false, retryInSeconds: 0 });
    assert.deepEqual(await kernel.run('pin-lock.lock'), { ok: false, reason: 'no-pin' });
    assert.deepEqual(kernel.window.locks, []);
    await until('вопрос о PIN', () => kernel.window.dialog !== undefined);
    assert.equal(kernel.window.dialog?.pluginId, 'pin-lock');
    kernel.answerDialog(kernel.window.dialog!.id, 'later');
  });

  it('задан PIN: замок закрывает окно, неверный не открывает, верный открывает; самого PIN в хранилище нет', async () => {
    const secrets = memorySecrets();
    await using kernel = await start({ os: { secrets } });
    assert.deepEqual(await kernel.run('pin-lock.set-pin', '4821'), { ok: true });
    const stored = record(secrets);
    assert.ok(!secrets.map.get(KEY)!.includes('4821'));
    assert.equal(stored.iterations, ITERATIONS);
    assert.deepEqual(await kernel.run('pin-lock.lock'), { ok: true });
    assert.deepEqual(kernel.window.locks, CLOSED);
    assert.deepEqual(await kernel.run('pin-lock.unlock', '0000'), { ok: false, reason: 'wrong' });
    assert.deepEqual(kernel.window.locks, CLOSED);
    assert.deepEqual(await kernel.run('pin-lock.unlock', '4821'), { ok: true });
    assert.deepEqual(kernel.window.locks, []);
    assert.equal(record(secrets).failures, 0, 'верный PIN сбрасывает счётчик');
  });

  it('перезапуск приложения: окно закрыто со старта, пока не введён PIN', async () => {
    const secrets = memorySecrets();
    {
      await using first = await start({ os: { secrets } });
      await first.run('pin-lock.set-pin', '4821');
    }
    await using kernel = await start({ os: { secrets } });
    assert.deepEqual(kernel.window.locks, CLOSED);
    assert.deepEqual(await kernel.run('pin-lock.unlock', '4821'), { ok: true });
    assert.deepEqual(kernel.window.locks, []);
  });

  it('после трёх неверных попыток пауза: не проходит и верный PIN, перезапуск её не снимает; по истечении проходит', async () => {
    const secrets = memorySecrets();
    {
      await using first = await start({ os: { secrets } });
      await first.run('pin-lock.set-pin', '4821');
      await first.run('pin-lock.lock');
      // Попытки разом: счётчик не теряет ни одной.
      const outcomes = await Promise.all(['1111', '2222', '3333'].map((pin) => first.run('pin-lock.unlock', pin)));
      assert.deepEqual(outcomes, [{ ok: false, reason: 'wrong' }, { ok: false, reason: 'wrong' }, { ok: false, reason: 'wrong', retryInSeconds: 5 }]);
      assert.equal(((await first.run('pin-lock.unlock', '4821')) as { reason: string }).reason, 'blocked');
      assert.deepEqual(first.window.locks, CLOSED);
    }
    await using kernel = await start({ os: { secrets } });
    assert.equal(((await kernel.run('pin-lock.unlock', '4821')) as { reason: string }).reason, 'blocked');
    assert.equal(((await kernel.run('pin-lock.status')) as { retryInSeconds: number }).retryInSeconds > 0, true);
    secrets.map.set(KEY, JSON.stringify({ ...record(secrets), blockedUntil: Date.now() - 1 }));
    assert.deepEqual(await kernel.run('pin-lock.unlock', '4821'), { ok: true });
    assert.deepEqual([record(secrets).failures, record(secrets).blockedUntil], [0, 0]);
  });

  it('смена и снятие PIN требуют текущего и считают неверные попытки', async () => {
    const secrets = memorySecrets();
    await using kernel = await start({ os: { secrets } });
    assert.deepEqual(await kernel.run('pin-lock.set-pin', '12'), { ok: false, reason: 'format' });
    assert.deepEqual(await kernel.run('pin-lock.clear-pin', '4821'), { ok: false, reason: 'no-pin' });
    await kernel.run('pin-lock.set-pin', '4821');
    assert.deepEqual(await kernel.run('pin-lock.set-pin', '9999'), { ok: false, reason: 'wrong' });
    assert.deepEqual(await kernel.run('pin-lock.set-pin', '9999', '1111'), { ok: false, reason: 'wrong' });
    assert.equal(record(secrets).failures, 2);
    assert.deepEqual(await kernel.run('pin-lock.set-pin', '9999', '4821'), { ok: true });
    await kernel.run('pin-lock.lock');
    assert.deepEqual(await kernel.run('pin-lock.unlock', '4821'), { ok: false, reason: 'wrong' });
    assert.deepEqual(await kernel.run('pin-lock.clear-pin', '9999'), { ok: true });
    assert.equal(secrets.map.has(KEY), false);
    assert.deepEqual(kernel.window.locks, [], 'снятый PIN не оставляет окно запертым');
  });

  it('другой плагин не может ни подбирать PIN, ни менять его', async () => {
    let other: PluginContext | undefined;
    const stranger: InlinePlugin = { manifest: { id: 'stranger', version: '1.0.0', engines: { cyborg: '^1' } }, module: { activate: (ctx) => void (other = ctx) } };
    await using kernel = await start({}, [stranger]);
    await kernel.waitForJournal({ kind: 'activated', pluginId: 'stranger' });
    for (const [command, args] of [['pin-lock.unlock', ['1111']], ['pin-lock.set-pin', ['1111']], ['pin-lock.clear-pin', ['1111']]] as const) {
      await assert.rejects(other!.commands.run(command, ...args), { code: 'PermissionDenied' }, command);
    }
  });

  it('блокировка экрана ОС и пробуждение закрывают окно; выключенные в настройке - нет', async () => {
    for (const [event, field] of [['screen-lock', 'onScreenLock'], ['resume', 'onResume']] as const) {
      {
        await using kernel = await start();
        await kernel.run('pin-lock.set-pin', '4821');
        kernel.emit({ kind: event });
        await until(`замок по ${event}`, () => kernel.window.locks.length === 1);
      }
      const { store } = memoryStore({ user: { 'pin-lock': { $version: 1, [field]: false } } });
      await using kernel = await start({ config: store });
      await kernel.run('pin-lock.set-pin', '4821');
      kernel.emit({ kind: event });
      await kernel.run('pin-lock.status');
      assert.deepEqual(kernel.window.locks, [], `${field}: false`);
    }
  });

  it('простой дольше idleSeconds закрывает окно; 0 выключает', async () => {
    let idle = 0;
    const load = { idleSeconds: () => idle, idlePoll: 10 };
    const settings = (idleSeconds: number) => memoryStore({ user: { 'pin-lock': { $version: 1, idleSeconds } } }).store;
    {
      await using kernel = await start({ load, config: settings(60) });
      await kernel.run('pin-lock.set-pin', '4821');
      idle = 59;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual(kernel.window.locks, []);
      idle = 61;
      await until('замок по простою', () => kernel.window.locks.length === 1);
    }
    idle = 0;
    await using kernel = await start({ load, config: settings(0) });
    await kernel.run('pin-lock.set-pin', '4821');
    idle = 100_000;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(kernel.window.locks, []);
  });

  it('без хранилища секретов ОС и с битой записью окно не остаётся запертым навсегда', async () => {
    await using noStore = await start({ os: { secrets: memorySecrets(false) } });
    assert.deepEqual(noStore.window.locks, []);
    await assert.rejects(noStore.run('pin-lock.set-pin', '4821'));
    const secrets = memorySecrets();
    secrets.map.set(KEY, 'мусор');
    await using broken = await start({ os: { secrets } });
    assert.deepEqual(broken.window.locks, []);
    assert.deepEqual(await broken.run('pin-lock.set-pin', '4821'), { ok: true });
  });
});
