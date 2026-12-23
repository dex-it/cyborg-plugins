// Перенос test/builtin-plugins.test.ts ai-cyborg (ai-cyborg#108) в части мода этого плагина: выбор, его хранение, отказы, повреждённый файл,
// разбор хуков, плагин поставки. Порядок «ядро первым» и скиллы ядра - у `sessions` и окна «Расширения» (T-39).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Remote } from '@cyborg-harness/contracts';
import type { AgentExtended } from '@cyborg-plugins/contracts';
import { ASSETS } from '../assets.generated.ts';
import { hooksOf, LIMITS_MOD, type BuiltinPlugin } from '../builtin.ts';
import { rig, type Rig } from './kit.ts';

const file = (r: Rig) => path.join(r.data, 'builtin-plugins.json');
/** Переключатель - член контракта; негодные типы аргументов доходят до поставщика как есть. */
const set = (r: Rig, name: unknown, enabled: unknown) => (r.agent as Remote<AgentExtended>).setBuiltin!(name as string, enabled as boolean) as Promise<BuiltinPlugin[]>;
let launched = 0;
async function modDirs(r: Rig): Promise<string[]> {
  const spec = await r.agent.launch({ sessionId: `m${String(++launched)}`, cwd: r.cwd });
  return spec.args.flatMap((a) => (a.startsWith('--plugin-dir=') ? [a.slice('--plugin-dir='.length)] : []));
}

describe('встроенный мод cyborg-limits', () => {
  it('по умолчанию включён: сессия получает --plugin-dir на записанный каталог мода', async () => {
    await using r = await rig();
    const [dir, ...rest] = await modDirs(r);
    assert.deepEqual(rest, []);
    assert.ok(dir?.startsWith(path.join(r.data, 'assets')));
    for (const [name, text] of Object.entries(ASSETS)) assert.equal(readFileSync(path.join(dir ?? '', name), 'utf8'), text, name);
    assert.equal(JSON.parse(readFileSync(path.join(dir ?? '', '.claude-plugin', 'plugin.json'), 'utf8')).name, LIMITS_MOD);
  });

  it('выключенный не идёт в новую сессию и помечен в списке; включённый обратно - снова идёт', async () => {
    await using r = await rig();
    const list = await set(r, LIMITS_MOD, false);
    assert.deepEqual(list.map((p) => [p.name, p.enabled, p.core]), [[LIMITS_MOD, false, false]]);
    assert.deepEqual(await modDirs(r), []);
    await set(r, LIMITS_MOD, true);
    assert.equal((await modDirs(r)).length, 1);
    assert.deepEqual(JSON.parse(readFileSync(file(r), 'utf8')), { disabled: [] });
  });

  it('выбор переживает новый экземпляр плагина', async () => {
    await using r = await rig({
      beforeStart: ({ data }) => {
        mkdirSync(data, { recursive: true });
        writeFileSync(path.join(data, 'builtin-plugins.json'), JSON.stringify({ disabled: [LIMITS_MOD] }));
      },
    });
    assert.deepEqual(await modDirs(r), []);
    const list = (await r.consumer.commands.run('agent-claude-code.builtins.list')) as BuiltinPlugin[];
    assert.deepEqual(list.map((p) => p.enabled), [false]);
  });

  it('неизвестное имя и негодные аргументы отклоняются, файл не пишется', async () => {
    await using r = await rig();
    for (const [name, enabled] of [['nope', false], ['no-manifest', false], ['../cyborg-limits', false]] as const) {
      await assert.rejects(set(r, name, enabled), /Такого встроенного плагина нет/);
    }
    for (const [name, enabled] of [[LIMITS_MOD, 'false'], [1, true]] as const) await assert.rejects(set(r, name, enabled));
    assert.equal(existsSync(file(r)), false);
  });

  it('повреждённый файл выбора - мод включён', async () => {
    await using r = await rig({
      beforeStart: ({ data }) => {
        mkdirSync(data, { recursive: true });
        writeFileSync(path.join(data, 'builtin-plugins.json'), '{oops');
      },
    });
    assert.equal((await modDirs(r)).length, 1);
  });

  it('хуки: событие со скриптами классического хука и файл модуля мода', () => {
    const hooks = hooksOf({
      hooks: { PostToolUse: [{ matcher: 'EnterWorktree', hooks: [{ type: 'command', command: 'bash "${CLAUDE_PLUGIN_ROOT}/hooks/lsp-reap.sh"' }] }], Stop: [] },
      modules: ['./limits-footer.tsx'],
    });
    assert.deepEqual(hooks, [
      { kind: 'hook', name: 'PostToolUse · lsp-reap.sh' },
      { kind: 'hook', name: 'Stop' },
      { kind: 'mod', name: 'limits-footer.tsx' },
    ]);
    assert.deepEqual(hooksOf(null), []);
  });

  it('плагин поставки: список несёт версию, описание и мод', async () => {
    await using r = await rig();
    const [mod] = (await r.consumer.commands.run('agent-claude-code.builtins.list')) as BuiltinPlugin[];
    assert.equal(mod?.name, LIMITS_MOD);
    assert.equal(mod?.version, '0.1.0');
    assert.match(mod?.description ?? '', /Лимиты подписки/);
    assert.ok(mod?.hooks.some((h) => h.kind === 'mod'));
  });
});
