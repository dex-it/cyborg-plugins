// Группа «Встроенные Cyborg» на ядре и в окне (T-39): список и переключатель - командами владельцев, неизвестное имя - отказ, без владельцев группы нет.
// Владельцы подставные: настоящим нужны агент и pty; их команды проверены тестами самих `sessions` и `agent-claude-code`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { AgentExtended } from '@cyborg-plugins/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import type { BuiltinPlugin } from '../shared.ts';
import { FakeElement, until, withDocument } from './dom.ts';
import { openWindow, rig } from './kit.ts';

/** Подставной владелец: список - командой; переключатель у `agent-claude-code` - член `cyborg.agent`, у `sessions` - команда. */
function owner(id: string, name: string, core: boolean, calls: unknown[][] = []): InlinePlugin {
  const agent = id === 'agent-claude-code';
  return {
    manifest: {
      id,
      version: '1.0.0',
      engines: { cyborg: '^1' },
      ...(agent && { provides: { 'cyborg.agent': { version: '1.2', bundledOnly: ['setBuiltin'] } } }),
      commands: { [`${id}.builtins.list`]: { callers: 'plugins' }, ...(!agent && { [`${id}.builtins.set`]: { args: ['string', 'boolean'], callers: 'plugins' } }) },
    },
    module: {
      activate(ctx: PluginContext) {
        let enabled = true;
        const list = (): BuiltinPlugin[] => [{ name, description: `про ${name}`, enabled, core, components: [], hooks: [{ kind: core ? 'hook' : 'mod', name: 'x' }] }];
        const toggle = (target: unknown, value: unknown): BuiltinPlugin[] => {
          calls.push([id, target, value]);
          enabled = value === true;
          return list();
        };
        ctx.commands.register(`${id}.builtins.list`, () => list());
        if (agent) ctx.contracts.provide('cyborg.agent', '1.2', { setBuiltin: async (target: string, value: boolean) => toggle(target, value) } as unknown as AgentExtended);
        else ctx.commands.register(`${id}.builtins.set`, toggle);
        return undefined;
      },
    },
  };
}

describe('встроенные плагины Cyborg в окне', () => {
  it('список собран у владельцев, ядро первым; переключатель уходит владельцу (у агента - членом контракта); неизвестное имя - отказ', async () => {
    const calls: unknown[][] = [];
    await using t = await rig({ extra: [owner('agent-claude-code', 'cyborg-limits', false, calls), owner('sessions', 'cyborg', true, calls)] });
    const list = (await t.run('claude-extensions.builtins')) as BuiltinPlugin[];
    assert.deepEqual(list.map((p) => p.name), ['cyborg', 'cyborg-limits']);
    const set = (await t.run('claude-extensions.builtin-set', 'cyborg-limits', false)) as { plugins: BuiltinPlugin[] };
    assert.deepEqual(set.plugins.map((p) => p.enabled), [true, false]);
    assert.deepEqual(calls, [['agent-claude-code', 'cyborg-limits', false]]);
    assert.deepEqual(await t.run('claude-extensions.builtin-set', 'нет', false), { error: 'Такого встроенного плагина нет' });
    assert.equal(calls.length, 1);
  });

  it('без владельцев список пуст, а не ошибка', async () => {
    await using t = await rig();
    assert.deepEqual(await t.run('claude-extensions.builtins'), []);
  });

  it('«Установленные»: первая группа, «Выключить» -> «Включить» и пояснение про новые сессии', async () => {
    await using t = await rig({ extra: [owner('sessions', 'cyborg', true)] });
    const { mount } = await import('../ui/extensions.ts');
    await withDocument(async () => {
      const opened = await openWindow(t, 'installed');
      const root = new FakeElement('div');
      root.mounted = true;
      const view = mount(root as unknown as HTMLElement, opened.ctx);
      const labels = () => root.byClass('ext-label').map((e) => e.textContent);
      const button = (label: string) => root.byClass('ext-row').find((r) => r.byClass('ext-label')[0]?.textContent === 'cyborg')?.findAll((e) => e.tagName === 'BUTTON' && e.textContent === label)[0];
      try {
        await until(() => labels()[0] === 'Встроенные Cyborg · в сессиях Cyborg', 'группа первая');
        (await until(() => button('Выключить'), 'выключить')).click();
        await until(() => button('Включить'), 'выключен');
        assert.match(root.find('ext-status').textContent, /cyborg выключен для новых сессий Cyborg; открытые сессии не меняются/);
      } finally {
        view.dispose();
        t.kernel.closeModal('claude-extensions', 'extensions', undefined);
        await opened.done;
      }
    });
  });
});
