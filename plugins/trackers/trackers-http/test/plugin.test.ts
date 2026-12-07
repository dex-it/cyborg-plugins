// Сверх пилота: состав, контракт провайдера, привязка токена к схеме и вид.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext, UiContext } from '@cyborg-harness/contracts';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import { memorySecrets, memoryStore, startKernel, type InlinePlugin } from '@cyborg-harness/testing';
import { mount } from '../ui/main.ts';
import { fakeGitlab } from './kit.ts';

const home = path.resolve(import.meta.dirname, '..');
const TOKEN = 'plugin-token-0001';

function consumer(seen: { ctx?: PluginContext }): InlinePlugin {
  return {
    manifest: { id: 'consumer', version: '1.0.0', engines: { cyborg: '^1' }, requires: { 'trackers-http.provider': '^1' } },
    module: { activate: (ctx) => void (seen.ctx = ctx) },
  };
}

/** Ядро с подставным GitLab; хаб назван человеком в слое пользователя. */
async function setup(hubs: (port: number) => unknown[], layer: 'user' | 'workspace' = 'user') {
  const fake = await fakeGitlab();
  const secrets = memorySecrets();
  const seen: { ctx?: PluginContext } = {};
  const { store } = memoryStore({ [layer]: { 'trackers-http': { $version: 1, hubs: hubs(fake.port) } } });
  const kernel = await startKernel({ plugins: [home, consumer(seen)], config: store, os: { secrets } });
  await kernel.waitForJournal({ kind: 'activated', pluginId: 'consumer' });
  const provider = seen.ctx?.contracts.get('trackers-http.provider', 1);
  assert.ok(provider);
  return {
    fake,
    secrets,
    kernel,
    provider,
    [Symbol.asyncDispose]: async () => {
      await kernel[Symbol.asyncDispose]();
      await fake.close();
    },
  };
}

describe('плагин trackers-http', () => {
  it('проверка состава без замечаний; из прав - только сеть к хабам из настройки', async () => {
    const report = await checkPlugin(home, { ignore: ['dist'] });
    assert.deepEqual(report.problems, []);
    assert.equal(report.permissions.length, 1, report.permissions.join('; '));
    assert.match(report.permissions[0] ?? '', /hubs/);
  });

  it('контракт trackers-http.provider: потребитель без права net получает хабы и список, но не токен', async () => {
    await using r = await setup((port) => [`http://127.0.0.1:${String(port)}`, 'не адрес с пробелами']);
    const address = `http://127.0.0.1:${String(r.fake.port)}`;
    r.fake.accept.set(`127.0.0.1:${String(r.fake.port)}`, TOKEN);
    await r.kernel.run('trackers-http.set-token', address, TOKEN);
    const hubs = await r.provider.hubs();
    assert.deepEqual(hubs, [
      { host: `127.0.0.1:${String(r.fake.port)}`, address, hasToken: true },
      { host: 'не адрес с пробелами', address: 'не адрес с пробелами', hasToken: false, invalid: true },
    ]);
    const listing = await r.provider.list(address, 'merge_requests', 'a/b');
    assert.deepEqual(listing.items.map((i) => i.title), ['MR 1', 'MR 2']);
    assert.ok(!JSON.stringify([hubs, listing]).includes(TOKEN));
  });

  it('токен, заданный для https, не уходит открытым текстом: ни по просьбе плагина, ни по адресу из файла воркспейса', async () => {
    await using r = await setup((port) => [`127.0.0.1:${String(port)}`]);
    const host = `127.0.0.1:${String(r.fake.port)}`;
    await r.kernel.run('trackers-http.set-token', `https://${host}`, TOKEN);
    assert.deepEqual([...r.secrets.map.keys()], [`trackers-http/token/${host}`]);
    await assert.rejects(async () => r.provider.list(`http://${host}`, 'issues', 'a/b'), /не задан токен/);
    assert.deepEqual(r.fake.seen, [], 'по http запрос не ушёл');
  });

  it('вид: хабы, ввод и забывание токена, список с пометкой неполноты, отказ показан текстом', async () => {
    class FakeElement {
      id = '';
      value = '';
      textContent = '';
      children: FakeElement[] = [];
      #listeners = new Map<string, () => void>();
      append(...nodes: FakeElement[]): void {
        this.children.push(...nodes);
      }
      replaceChildren(...nodes: FakeElement[]): void {
        this.children = nodes;
      }
      addEventListener(type: string, listener: () => void): void {
        this.#listeners.set(type, listener);
      }
      click(): void {
        this.#listeners.get('click')?.();
      }
      find(id: string): FakeElement {
        const walk = (node: FakeElement): FakeElement | undefined => (node.id === id ? node : node.children.map(walk).find(Boolean));
        const found = walk(this);
        assert.ok(found, `нет элемента ${id}`);
        return found;
      }
    }
    Object.assign(globalThis, { document: { createElement: () => new FakeElement() } });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const calls: unknown[][] = [];
    const stored: unknown[] = [];
    let hubs: unknown[] = [];
    let fail = false;
    const ctx = {
      commands: {
        run: async (command: string, ...args: unknown[]) => {
          calls.push([command, ...args]);
          if (command === 'trackers-http.hubs') return hubs;
          if (command !== 'trackers-http.list') return {};
          if (fail) throw new Error('trackers-http: gitlab.example ответил 500');
          return { kind: 'issues', truncated: true, items: [{ id: '7', title: 'Починить', url: 'https://gitlab.example/a/b/-/issues/7', state: 'opened' }] };
        },
      },
      state: { value: { project: 'a/b' }, set: async (value: unknown) => void stored.push(value) },
      onVisibilityChange: (listener: (visible: boolean) => void) => {
        show = listener;
        return { dispose: () => undefined };
      },
    } as unknown as UiContext;
    let show: (visible: boolean) => void = () => undefined;

    const root = new FakeElement();
    mount(root as unknown as HTMLElement, ctx);
    await settle();
    assert.match(root.find('status').textContent, /Хабов нет/);
    hubs = [{ host: 'gitlab.example', address: 'https://gitlab.example', hasToken: false }];
    show(true);
    await settle();
    assert.equal(root.find('hub').value, 'https://gitlab.example');
    assert.equal(root.find('hub').children[0]?.textContent, 'https://gitlab.example (нет токена)');
    assert.equal(root.find('status').textContent, '');
    assert.equal(root.find('project').value, 'a/b', 'проект из памяти вида');

    root.find('token').value = ` ${TOKEN} `;
    root.find('save').click();
    assert.equal(root.find('token').value, '', 'поле токена очищается сразу');
    await settle();
    root.find('kind').value = 'issues';
    root.find('show').click();
    await settle();
    assert.equal(root.find('status').textContent, 'Показаны первые 1, список неполон.');
    assert.deepEqual(root.find('items').children[0]?.children.map((c) => c.textContent), ['#7 Починить', 'https://gitlab.example/a/b/-/issues/7']);
    assert.deepEqual(stored, [{ project: 'a/b' }]);
    fail = true;
    root.find('show').click();
    await settle();
    assert.equal(root.find('status').textContent, 'trackers-http: gitlab.example ответил 500');
    assert.equal(root.find('items').children.length, 0);
    root.find('forget').click();
    await settle();
    assert.deepEqual(calls.filter(([c]) => c !== 'trackers-http.hubs'), [
      ['trackers-http.set-token', 'https://gitlab.example', TOKEN],
      ['trackers-http.list', 'https://gitlab.example', 'issues', 'a/b'],
      ['trackers-http.list', 'https://gitlab.example', 'issues', 'a/b'],
      ['trackers-http.clear-token', 'https://gitlab.example'],
    ]);
  });
});
