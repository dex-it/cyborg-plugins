// Встроенные плагины Claude Code сессий (T-39): перенос test/builtin-plugins.test.ts ai-cyborg (0406ec7) на ресурсы плагина вместо каталога `plugins/` и проверка на ядре,
// что выключенное ядро не доходит до новой сессии.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginOs, Remote } from '@cyborg-harness/contracts';
import type { SessionsV13 } from '@cyborg-plugins/contracts';
import { builtinPlugins, builtinRoots, CORE_PLUGIN, hooksOf } from '../builtin.ts';
import { ASK_MOD_DIR, ASK_MOD_NAME, PARALLEL_PROMPT, PARALLEL_SKILL } from '../delegate.ts';
import { rig, type Rig } from './kit.ts';

/** Переключатель - член контракта, а не команда. */
const toggle = (r: Rig, name: string, enabled: boolean): Promise<unknown> => (r.sessions as Remote<SessionsV13>).setBuiltin!(name, enabled);

const manifest = (name: string): string => JSON.stringify({ name, description: `про ${name}`, version: '0.1.0' });

/** Ресурсы с ядром и названными модами. */
const assetsOf = (...mods: string[]): Record<string, string> => ({
  '.claude-plugin/plugin.json': manifest('cyborg'),
  'mods/no-manifest/skills/x/SKILL.md': '',
  ...Object.fromEntries(mods.map((name) => [`mods/${name}/.claude-plugin/plugin.json`, manifest(name)])),
});

async function fixture(t: { after: (fn: () => Promise<void>) => void }): Promise<{ os: Pick<PluginOs, 'fs' | 'paths'>; file: string }> {
  const data = await mkdtemp(path.join(tmpdir(), 'cyborg-builtin-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const fs = { readText: (f: string) => readFile(f, 'utf8'), writeText: (f: string, text: string) => writeFile(f, text), mkdir: (d: string) => mkdir(d, { recursive: true }).then(() => undefined) };
  return { os: { fs, paths: { data } } as unknown as Pick<PluginOs, 'fs' | 'paths'>, file: path.join(data, 'builtin-plugins.json') };
}

describe('встроенные плагины Cyborg', () => {
  it('ядро первым, остальные по алфавиту; каталог без манифеста не плагин', () => {
    assert.deepEqual(builtinRoots(assetsOf('zeta', 'alpha')).map((r) => r.name), ['cyborg', 'alpha', 'zeta']);
  });

  it('выключенный плагин помечен в списке; выбор переживает новый экземпляр', async (t) => {
    const { os, file } = await fixture(t);
    const list = await builtinPlugins(os, assetsOf('cyborg-ask')).set('cyborg', false);
    assert.deepEqual(list.map((p) => [p.name, p.enabled, p.core]), [['cyborg', false, true], ['cyborg-ask', true, false]]);
    const again = builtinPlugins(os, assetsOf('cyborg-ask'));
    assert.deepEqual(await again.disabled(), ['cyborg']);
    await again.set('cyborg', true);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { disabled: [] });
  });

  it('неизвестное имя и негодные аргументы отклоняются, файл не пишется', async (t) => {
    const { os, file } = await fixture(t);
    const store = builtinPlugins(os, assetsOf());
    for (const [name, enabled] of [['nope', false], ['no-manifest', false], ['../cyborg', false], ['cyborg', 'false'], [1, true]] as const) {
      await assert.rejects(store.set(name, enabled), /Такого встроенного плагина нет/);
    }
    assert.equal(existsSync(file), false);
  });

  it('повреждённый файл выбора - все плагины включены; нет ресурсов - нет плагинов', async (t) => {
    const { os, file } = await fixture(t);
    await writeFile(file, '{oops');
    assert.deepEqual((await builtinPlugins(os, assetsOf()).list()).map((p) => p.enabled), [true]);
    assert.deepEqual(await builtinPlugins(os, {}).list(), []);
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

  it('плагины поставки: ядро несёт скилл инструкции параллельных сессий и хук', async (t) => {
    const { os } = await fixture(t);
    const list = await builtinPlugins(os).list();
    assert.equal(list[0]?.name, CORE_PLUGIN);
    assert.equal(PARALLEL_SKILL.split(':')[0], CORE_PLUGIN);
    assert.ok(list[0]?.components.some((c) => c.kind === 'skill' && `${CORE_PLUGIN}:${c.name}` === PARALLEL_SKILL && c.description !== ''));
    assert.ok(list[0]?.version);
    assert.ok(list[0]?.hooks.some((h) => h.name === 'PostToolUse · lsp-reap.sh'));
  });

  it('на ядре: выключенное ядро новая сессия не получает - ни --plugin-dir, ни повода делегировать; включённое возвращается', async () => {
    await using r = await rig();
    const launch = async (): Promise<{ dir: boolean; prompt: boolean }> => {
      await r.sessions.create({ cwd: r.repoA });
      const { args } = r.last();
      return { dir: args.some((a) => a.startsWith('--plugin-dir=') && a.includes('/sessions/') && !a.endsWith(ASK_MOD_DIR)), prompt: args.some((a) => a.includes(PARALLEL_PROMPT)) };
    };
    assert.deepEqual(await launch(), { dir: true, prompt: true });
    await toggle(r, CORE_PLUGIN, false);
    assert.deepEqual(await launch(), { dir: false, prompt: false });
    await toggle(r, CORE_PLUGIN, true);
    assert.deepEqual(await launch(), { dir: true, prompt: true });
    await assert.rejects(Promise.resolve(toggle(r, 'нет', false)), /Такого встроенного плагина нет/);
  });

  it('на ядре: мод cyborg-ask есть в списке и выключается отдельно от ядра', async () => {
    await using r = await rig();
    const dirs = async (): Promise<boolean[]> => {
      await r.sessions.create({ cwd: r.repoA });
      const flags = r.last().args.filter((a) => a.startsWith('--plugin-dir=') && a.includes('/sessions/'));
      return [flags.some((a) => !a.endsWith(ASK_MOD_DIR)), flags.some((a) => a.endsWith(ASK_MOD_DIR))];
    };
    assert.deepEqual(((await r.kernel.runOwn('sessions', 'sessions.builtins.list')) as { name: string }[]).map((p) => p.name), [CORE_PLUGIN, ASK_MOD_NAME]);
    assert.deepEqual(await dirs(), [true, true]);
    await toggle(r, ASK_MOD_NAME, false);
    assert.deepEqual(await dirs(), [true, false]);
    await toggle(r, ASK_MOD_NAME, true);
    await toggle(r, CORE_PLUGIN, false);
    assert.deepEqual(await dirs(), [false, true]);
  });
});
