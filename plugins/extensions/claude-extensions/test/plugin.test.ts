// Плагин на настоящем ядре: меню, команды, права шлюза, запись настроек только в своей области, проверка связи только по кнопке, поведение под защитой файлов агента.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { ProtectedFileRule } from '@cyborg-harness/core';
import type { InlinePlugin } from '@cyborg-harness/testing';
import manifest from '../manifest.json' with { type: 'json' };
import { CHANNELS } from '../index.ts';
import type { ExtensionsReply, ProbeReply, ActionReply } from '../shared.ts';
import { TABS } from '../protocol.ts';
import { openWindow, rig, type Rig } from './kit.ts';

const lastArgs = (calls: { args: string }[]): string[] => calls.map((c) => c.args);

describe('меню «Расширения»', () => {
  const own = (t: Rig) => t.kernel.menus.filter((m) => m.pluginId === 'claude-extensions');
  const searchManifest = path.resolve(import.meta.dirname, '../../../code/search/manifest.json');

  it('пункты по вкладкам окна, сочетание у магазинов и никакого повтора', async () => {
    await using t = await rig();
    const found = own(t);
    assert.deepEqual(found.map((i) => `${i.menu}:${i.id}`), TABS.map((tab) => `tools:${tab}`));
    assert.equal(found.find((i) => i.id === 'marketplaces')?.accelerator, 'CmdOrCtrl+Shift+X');
    const keys = found.map((i) => i.accelerator).filter(Boolean);
    assert.equal(new Set(keys).size, keys.length);
    const search = (JSON.parse(readFileSync(searchManifest, 'utf8')) as { contributes: { menus: { accelerator?: string }[] } }).contributes.menus.map((i) => i.accelerator);
    for (const key of keys) assert.ok(!search.includes(key), `${key} занято поиском`);
  });

  it('доступны только при проекте и открывают свою вкладку', async () => {
    await using without = await rig({ noProject: true });
    await using t = await rig();
    for (const tab of TABS) {
      assert.equal(own(without).find((i) => i.id === tab)?.enabled, false, tab);
      assert.equal(own(t).find((i) => i.id === tab)?.enabled, true, tab);
      const opened = await openWindow(t, tab);
      assert.deepEqual(opened.data.tab, tab);
      t.kernel.closeModal('claude-extensions', 'extensions', undefined);
      await opened.done;
    }
  });
});

describe('вклад в окно и права', () => {
  it('у каждого канала ai-cyborg есть команда манифеста', () => {
    for (const command of Object.values(CHANNELS)) assert.ok(command.endsWith('*') || command in manifest.commands, command);
  });

  it('пишет только в свои данные, `-y` и `--accept-command` запрещены правилами, программа одна - claude в оболочке входа', () => {
    assert.deepEqual(manifest.permissions['fs.write'], ['plugin-data']);
    assert.deepEqual(manifest.permissions.net, ['api.github.com', 'raw.githubusercontent.com', 'config:hubHosts']);
    for (const rule of manifest.permissions.process) {
      assert.equal(rule.program, '$SHELL');
      assert.deepEqual(rule.args.slice(0, 3), ['-lc', 'exec claude "$@"', 'cyborg']);
      if (['install', 'uninstall', 'add', 'remove'].some((verb) => rule.args.includes(verb))) assert.deepEqual(rule.deny, ['-y', '--yes', '--accept-command'], rule.args.join(' '));
    }
  });

  it('другой плагин не может ни установить, ни прочитать: команды открыты только человеку и своему виду', async () => {
    const answers: string[] = [];
    await using t = await rig({
      extra: [
        {
          manifest: { id: 'stranger', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'stranger.try': {} } },
          module: {
            activate(ctx: PluginContext) {
              ctx.commands.register('stranger.try', async () => {
                await ctx.commands.run('claude-extensions.act', { kind: 'install', plugin: 'smk-remote@smoke-market', scope: 'user' }).then(
                  () => answers.push('выполнено'),
                  (error: unknown) => answers.push(String((error as { code?: string }).code)),
                );
              });
              return undefined;
            },
          },
        },
      ],
    });
    await t.kernel.run('stranger.try');
    assert.deepEqual(answers, ['PermissionDenied']);
    assert.deepEqual(t.calls(), []);
  });
});

describe('чтение и действия на настоящем шлюзе', () => {
  it('сводка: магазин, плагин, личный скилл и серверы без секретов; запускается только чтение, `mcp list` - нет', async () => {
    await using t = await rig();
    const reply = (await t.run('claude-extensions.load', { dirs: [t.repo] })) as ExtensionsReply;
    assert.equal(reply.claude.version, '2.1.314');
    assert.deepEqual(reply.problems, []);
    assert.deepEqual(reply.marketplaces.map((m) => [m.name, m.plugins.map((p) => p.name)]), [['smoke-market', ['smk-plugin', 'smk-remote']]]);
    assert.deepEqual(reply.plugins.map((p) => [p.id, p.components.map((c) => c.name)]), [['smk-plugin@smoke-market', ['smk-skill']]]);
    assert.deepEqual(reply.standalone.map((s) => s.name), ['own-skill']);
    assert.deepEqual(reply.mcp.map((s) => `${s.scope}:${s.name}`), ['user:smk-mcp', 'project:shared']);
    assert.ok(!JSON.stringify(reply).includes('SECRET'));
    assert.ok(lastArgs(t.calls()).every((a) => /^(--version|plugin list --json|plugin marketplace list --json)$/.test(a)), lastArgs(t.calls()).join('\n'));
    // Общий список снят вне репозиториев, по разу - в каждом репозитории.
    const lists = t.calls().filter((c) => c.args === 'plugin list --json').map((c) => c.cwd);
    assert.equal(lists.length, 2);
    assert.ok(lists.includes(t.repo));
  });

  it('связь проверяется только своей командой (кнопкой), в нейтральном каталоге при null', async () => {
    await using t = await rig();
    await t.run('claude-extensions.load', { dirs: [t.repo] });
    assert.ok(!lastArgs(t.calls()).includes('mcp list'));
    const probe = (await t.run('claude-extensions.probe', null)) as ProbeReply;
    assert.deepEqual(probe.entries.map((e) => [e.name, e.health]), [['smk-mcp', 'connected'], ['claude.ai Gmail', 'connected']]);
    assert.equal(lastArgs(t.calls()).filter((a) => a === 'mcp list').length, 1);
    assert.notEqual(t.calls().at(-1)?.cwd, t.repo);
  });

  it('`.claude/settings.json` репозитория появляется только от действия в области «Проект»', async () => {
    await using t = await rig();
    const act = (value: object) => t.run('claude-extensions.act', value) as Promise<ActionReply>;
    assert.equal((await act({ kind: 'install', plugin: 'smk-remote@smoke-market', scope: 'user' })).ok, true);
    assert.equal(t.settings('project'), null);
    assert.equal((await act({ kind: 'install', plugin: 'smk-remote@smoke-market', scope: 'local', dir: t.repo })).ok, true);
    assert.equal(t.settings('project'), null);
    assert.ok(t.settings('local'));
    assert.equal((await act({ kind: 'install', plugin: 'smk-remote@smoke-market', scope: 'project', dir: t.repo })).ok, true);
    assert.match(t.settings('project') ?? '', /smk-remote@smoke-market/);
    assert.equal((await act({ kind: 'uninstall', plugin: 'smk-remote@smoke-market', scope: 'project', dir: t.repo })).message, 'Готово: smk-remote@smoke-market');
    assert.deepEqual(
      lastArgs(t.calls()),
      ['user', 'local', 'project']
        .map((scope) => `plugin install smk-remote@smoke-market --scope ${scope} --json`)
        .concat('plugin uninstall smk-remote@smoke-market --scope project --json'),
    );
  });

  it('каталог вне проектов и негодное действие отклоняются до запуска claude', async () => {
    await using t = await rig();
    await assert.rejects(t.run('claude-extensions.act', { kind: 'install', plugin: 'p@m', scope: 'project', dir: t.home }), /вне репозиториев/);
    await assert.rejects(t.run('claude-extensions.act', { kind: 'install', plugin: '-y@m', scope: 'user' }), /Некорректное действие/);
    await assert.rejects(t.run('claude-extensions.load', { dirs: [t.home] }), /вне репозиториев/);
    await assert.rejects(t.run('claude-extensions.probe', '/etc'), /вне репозиториев/);
    await assert.rejects(t.run('claude-extensions.link', 'file:///etc/passwd'), /http и https/);
    assert.deepEqual(t.calls(), []);
  });

  it('под защитой файлов агента ядра (адаптер Electron) настройки не читаются: это названо, остальное показано', async () => {
    // Перечень берётся у настоящего адаптера: изменится в ядре - изменится и здесь.
    const file = path.resolve(import.meta.dirname, '../../../../node_modules/@cyborg-harness/electron/dist/src/agent-files.js');
    const { AGENT_FILES } = (await import(pathToFileURL(file).href)) as { AGENT_FILES: readonly ProtectedFileRule[] };
    await using t = await rig({ os: { protectedFiles: AGENT_FILES } });
    const reply = (await t.run('claude-extensions.load', { dirs: [t.repo] })) as ExtensionsReply;
    assert.match(reply.problems[0] ?? '', /^Чтение закрыто приложением или правами плагина: .*\.claude\.json.*\.mcp\.json/);
    assert.equal(reply.problems.length, 1);
    assert.deepEqual(reply.mcp, []);
    assert.deepEqual(reply.marketplaces.map((m) => m.name), ['smoke-market']);
    assert.deepEqual(reply.plugins.map((p) => p.id), ['smk-plugin@smoke-market']);
    assert.deepEqual(reply.standalone.map((s) => s.name), ['own-skill']);
  });
});

/** Подставные поставщики `cyborg.sessions` и `cyborg.git`: настоящим нужны агент, pty и git. */
function provider(contract: 'cyborg.sessions' | 'cyborg.git', impl: object): InlinePlugin {
  return {
    manifest: { id: `fake-${contract.slice(7)}`, version: '1.0.0', engines: { cyborg: '^1' }, provides: { [contract]: '1.4.0' } },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide(contract, '1.4.0', impl as never);
        return undefined;
      },
    },
  };
}

describe('проект и активная сессия окна', () => {
  const sessions = (list: object[], active: string | null) => ({ list: async () => list, active: async () => active, onChange: () => ({ dispose: () => undefined }) });

  it('сессия вне репозиториев проекта: показана областью «Сессия», но шлюз не пускает туда claude и это названо; удалённая сессия не считается', async () => {
    const worktree = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-wt-')));
    mkdirSync(path.join(worktree, 'sub'));
    await using t = await rig({
      extra: [
        provider('cyborg.sessions', sessions([{ id: 's1', title: 'a', cwd: path.join(worktree, 'sub') }, { id: 's2', title: 'b', cwd: '/remote', remote: { host: 'h' } }], 's1')),
        provider('cyborg.git', { root: async () => worktree }),
      ],
    });
    const opened = await openWindow(t, 'installed');
    assert.deepEqual(opened.data.context, { repos: [t.repo], session: { root: worktree, repo: worktree } });
    t.kernel.closeModal('claude-extensions', 'extensions', undefined);
    await opened.done;
    const probe = (await t.run('claude-extensions.probe', worktree)) as ProbeReply;
    assert.deepEqual(probe.entries, []);
    assert.ok(probe.error);
    assert.deepEqual(t.calls(), []);
    await assert.rejects(t.run('claude-extensions.probe', '/remote'), /вне репозиториев/);
    rmSync(worktree, { recursive: true, force: true });
  });

  it('git не ответил - корнем служит каталог сессии, репозиторий берётся из проекта', async () => {
    let cwd = '';
    await using t = await rig({
      extra: [
        provider('cyborg.sessions', { list: async () => [{ id: 's1', title: 'a', cwd }], active: async () => 's1', onChange: () => ({ dispose: () => undefined }) }),
        provider('cyborg.git', { root: async () => Promise.reject(new Error('git сломан')) }),
      ],
    });
    cwd = path.join(t.repo, 'src');
    mkdirSync(cwd);
    const opened = await openWindow(t, 'mcp');
    assert.deepEqual(opened.data.context.session, { root: cwd, repo: t.repo });
    t.kernel.closeModal('claude-extensions', 'extensions', undefined);
    await opened.done;
  });

  it('сессии не отвечают: окно всё равно открывается, без проекта и сессии', async () => {
    await using t = await rig({ extra: [provider('cyborg.sessions', { list: async () => Promise.reject(new Error('нет связи')), active: async () => 's1', onChange: () => ({ dispose: () => undefined }) })] });
    const opened = await openWindow(t, 'mcp');
    assert.deepEqual(opened.data.context, { repos: [], session: null });
    t.kernel.closeModal('claude-extensions', 'extensions', undefined);
    await opened.done;
  });

  it('ссылка http уходит в систему, негодная высота окна не записывается', async () => {
    await using t = await rig();
    // В тест-ките открывать нечем: отказ среды значит, что права `shell` пропустили адрес.
    await assert.rejects(t.run('claude-extensions.link', 'https://github.com/o/r'), /открытия в системе нет в этой среде/);
    for (const height of [1, 319, 4097, 500.5]) await assert.rejects(t.run('claude-extensions.size', height), /высота/);
  });
});
