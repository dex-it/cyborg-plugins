// Плагин на настоящем ядре: меню, команды, права шлюза, запись настроек только в своей области, проверка связи только по кнопке, поведение под защитой файлов агента.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { ProtectedFileRule, RelocatedPath } from '@cyborg-harness/core';
import type { InlinePlugin } from '@cyborg-harness/testing';
import manifest from '../manifest.json' with { type: 'json' };
import { CLAUDE_ADD_SCRIPT } from '../extensions.ts';
import { CHANNELS } from '../index.ts';
import { HOST_AGNOSTIC_TOKEN_ENV } from '../../../workbench/managed-env/names.ts';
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
      const script = rule.args.includes('add') ? CLAUDE_ADD_SCRIPT : 'exec claude "$@"';
      assert.deepEqual(rule.args.slice(0, 3), ['-lc', script, 'cyborg'], rule.args.join(' '));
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

  // FR-14009: адрес магазина называет человек или хаб, на любой хост.
  it('`marketplace add` не получает токенов без привязки к хосту - ни из слоя окружения, ни из профиля оболочки; остальным действиям они остаются', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-tokens-')));
    try {
      // Профиль входа экспортирует токены заново и ставит впереди claude, который записывает, что получил.
      const exports = HOST_AGNOSTIC_TOKEN_ENV.filter((name) => name !== 'GH_ENTERPRISE_TOKEN').map((name) => `export ${name}=profile`);
      writeFileSync(path.join(dir, 'shell'), `#!/bin/sh\nshift\n${exports.join('\n')}\nexport GH_TOKEN=bound\nPATH='${dir}':$PATH\nexec /bin/sh -c "$@"\n`, { mode: 0o755 });
      writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\nenv | grep -E '^(GH|GITHUB|GITLAB|OAUTH)_' | cut -d= -f1 > '${dir}/'"$2-$3"\nprintf '{"outcome":"ok","message":"готово"}\\n'\n`, { mode: 0o755 });
      const layer: InlinePlugin = {
        manifest: { id: 'layer', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'env.layer': true } },
        module: {
          async activate(ctx: PluginContext) {
            await ctx.os.envLayer?.set({ set: { GH_ENTERPRISE_TOKEN: 'layer' }, unset: [] });
            return undefined;
          },
        },
      };
      await using t = await rig({ extra: [layer], os: { env: { PATH: process.env.PATH ?? '', HOME: dir, SHELL: path.join(dir, 'shell') } } });
      await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'layer' });
      const names = (file: string) => readFileSync(path.join(dir, file), 'utf8').split('\n').filter((n) => n && n !== 'GH_PROMPT_DISABLED').sort();
      assert.equal(((await t.run('claude-extensions.act', { kind: 'marketplace-add', source: 'acme/market', scope: 'user' })) as ActionReply).ok, true);
      assert.deepEqual(names('marketplace-add'), ['GH_TOKEN']);
      assert.equal(((await t.run('claude-extensions.act', { kind: 'install', plugin: 'p@m', scope: 'user' })) as ActionReply).ok, true);
      assert.deepEqual(names('install-p@m'), [...HOST_AGNOSTIC_TOKEN_ENV, 'GH_TOKEN'].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('под защитой файлов агента ядра (адаптер Electron) настройки читаются: серверы MCP из файлов и магазины из настроек видны, значений env и headers в ответе нет', async () => {
    await using t = await rig({ os: await electronRules() });
    mkdirSync(path.join(t.repo, '.claude'), { recursive: true });
    writeFileSync(path.join(t.repo, '.claude', 'settings.json'), JSON.stringify({ extraKnownMarketplaces: { 'team-market': { source: { source: 'github', repo: 'acme/market' } } }, env: { TOKEN: 'SECRET' } }));
    const reply = (await t.run('claude-extensions.load', { dirs: [t.repo] })) as ExtensionsReply;
    assert.deepEqual(reply.problems, []);
    assert.deepEqual(reply.mcp.map((s) => s.name).sort(), ['shared', 'smk-mcp']);
    assert.deepEqual(reply.marketplaces.map((m) => m.name).sort(), ['smoke-market', 'team-market']);
    assert.ok(!JSON.stringify(reply).includes('SECRET'));
  });

  it('скиллы ссылками наружу из ~/.claude/skills не читаются, и об этом говорит строка состояния', async () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-outside-')));
    try {
      writeFileSync(path.join(outside, 'SKILL.md'), '---\nname: чужой\ndescription: SECRET\n---\n');
      await using t = await rig();
      const skills = path.join(t.home, '.claude', 'skills');
      // Ссылкой бывает и каталог скилла, и один его SKILL.md.
      symlinkSync(outside, path.join(skills, 'linked'));
      mkdirSync(path.join(skills, 'file-link'));
      symlinkSync(path.join(outside, 'SKILL.md'), path.join(skills, 'file-link', 'SKILL.md'));
      const reply = (await t.run('claude-extensions.load', { dirs: [t.repo] })) as ExtensionsReply;
      assert.deepEqual(reply.standalone.map((s) => s.name), ['own-skill']);
      assert.ok(!JSON.stringify(reply).includes('SECRET'), 'граница чтения та же');
      assert.deepEqual(reply.problems, ['Не прочитано, ссылка наружу или нет прав: ~/.claude/skills/file-link/SKILL.md, ~/.claude/skills/linked']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('CLAUDE_CONFIG_DIR из «Окружения» собственные чтения не переносит: они идут по унаследованному при запуске (~/.claude)', async () => {
    const custom = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-config-')));
    try {
      writeFileSync(path.join(custom, '.claude.json'), JSON.stringify({ mcpServers: { moved: { command: '/bin/srv' } } }));
      // Владелец слоя, как `managed-env`: значение уходит процессам и в `env.get`, снимок называет, что задано им.
      const managed: InlinePlugin = {
        manifest: { id: 'managed-env', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'env.layer': true }, provides: { 'cyborg.env': '1.0' } },
        module: {
          async activate(ctx: PluginContext) {
            await ctx.os.envLayer?.set({ set: { CLAUDE_CONFIG_DIR: custom }, unset: [] });
            ctx.contracts.provide('cyborg.env' as never, '1.0', { snapshot: async () => ({ set: { CLAUDE_CONFIG_DIR: custom }, unset: [], starting: false }) } as never);
            return undefined;
          },
        },
      };
      await using t = await rig({ extra: [managed], os: await electronRules() });
      const reply = (await t.run('claude-extensions.load', { dirs: [t.repo] })) as ExtensionsReply;
      assert.deepEqual(reply.mcp.map((s) => s.name).sort(), ['shared', 'smk-mcp']);
    } finally {
      rmSync(custom, { recursive: true, force: true });
    }
  });

  it('CLAUDE_CONFIG_DIR: настройки читаются из своего каталога Claude Code', async () => {
    const custom = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-config-')));
    try {
      writeFileSync(path.join(custom, '.claude.json'), JSON.stringify({ mcpServers: { moved: { command: '/bin/srv' } } }));
      const rules = await electronRules();
      await using base = await rig({ os: rules });
      const env = { PATH: process.env.PATH ?? '', HOME: base.home, CLAUDE_CONFIG_DIR: custom };
      await using t = await rig({ os: { ...rules, env } });
      const reply = (await t.run('claude-extensions.load', { dirs: [t.repo] })) as ExtensionsReply;
      assert.deepEqual(reply.mcp.map((s) => s.name).sort(), ['moved', 'shared']);
    } finally {
      rmSync(custom, { recursive: true, force: true });
    }
  });
});

/** Перечень защищённых файлов и перенос `~/.claude` берутся у настоящего адаптера: изменятся в ядре - изменятся и здесь. */
async function electronRules(): Promise<{ protectedFiles: readonly ProtectedFileRule[]; relocated: readonly RelocatedPath[] }> {
  const file = path.resolve(import.meta.dirname, '../../../../node_modules/@cyborg-harness/electron/dist/src/agent-files.js');
  const { AGENT_FILES, AGENT_RELOCATED } = (await import(pathToFileURL(file).href)) as { AGENT_FILES: readonly ProtectedFileRule[]; AGENT_RELOCATED: readonly RelocatedPath[] };
  return { protectedFiles: AGENT_FILES, relocated: AGENT_RELOCATED };
}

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

  it('сессия в связанном worktree вне репозиториев проекта (workspace.worktrees): настройки читаются и claude идёт в нём', async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-ext-wt-')));
    try {
      const worktree = path.join(base, 'wt');
      await using t = await rig({
        extra: [
          provider('cyborg.sessions', sessions([{ id: 's1', title: 'a', cwd: worktree }], 's1')),
          provider('cyborg.git', { root: async () => worktree }),
        ],
      });
      const git = (...args: string[]) => execFileSync('git', ['-C', t.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      git('commit', '-q', '-m', 'init');
      git('worktree', 'add', '-q', worktree);
      const reply = (await t.run('claude-extensions.load', { dirs: [worktree] })) as ExtensionsReply;
      assert.deepEqual(reply.problems, []);
      assert.ok(reply.mcp.some((s) => s.name === 'shared'), 'сервер из .mcp.json worktree');
      const probe = (await t.run('claude-extensions.probe', worktree)) as ProbeReply;
      assert.equal(probe.error, undefined);
      assert.ok(t.calls().some((c) => c.cwd === worktree && c.args === 'mcp list'), 'проверка связи запущена в worktree');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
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
    for (const height of [1, 319, 4097, 500.5]) await assert.rejects(t.run('claude-extensions.size', height, 920), /размер/);
    for (const width of [519, 4097, 700.5]) await assert.rejects(t.run('claude-extensions.size', 600, width), /размер/);
  });
});
