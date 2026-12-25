// Перенос части test/remote-auth.test.ts ai-cyborg, которая относится к главной части: collectGitAuth, токен Claude, окружение gh и glab.
// Часть про демон (gitAuthEnv, agentAuthEnv, readAuth) перенесена в companions/agentd/test/git-auth.test.ts вместе с кодом демона.
// Изменено: ClaudeTokenStore хранит токен в хранилище секретов ядра, а не в файле под safeStorage Electron.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { memorySecrets, startKernel, type InlinePlugin } from '@cyborg-harness/testing';
import { HOST_AGNOSTIC_TOKEN_ENV } from '../../../workbench/managed-env/names.ts';
import { collectGitAuth, GITHUB_COM_TOKEN_ENV, parseRemote, type CliRunner } from '../auth.ts';
import { ClaudeTokenStore, TOKEN_KEY } from '../token.ts';
import { CLAUDE_TOKEN, manifest, PLUGIN_DIR, rig } from './kit.ts';

describe('collectGitAuth', () => {
  const runner = (answers: Record<string, string>, calls: string[]): CliRunner => async (cmd, args) => {
    const line = `${cmd} ${args.join(' ')}`;
    calls.push(line);
    const out = answers[line];
    return { code: out === undefined ? 1 : 0, stdout: out ?? '' };
  };

  it('github.com - у gh, прочий хост - у glab, затем у gh как GitHub Enterprise; хост без токена пропущен; каждый хост спрошен один раз', async () => {
    const calls: string[] = [];
    const creds = await collectGitAuth(
      ['git@github.com:o/a.git', 'https://github.com/o/b.git', 'git@gl.example.com:o/c.git', 'git@ghe.example.com:o/d.git', 'git@none.example.com:o/e.git', 'не адрес'],
      runner(
        {
          'gh auth token --hostname github.com': 'gho_A\n',
          'glab config get token --host gl.example.com': 'glpat-B\n',
          'gh auth token --hostname ghe.example.com': 'ghe_C\n',
        },
        calls,
      ),
    );
    assert.deepEqual(creds, [
      { kind: 'github', host: 'github.com', token: 'gho_A' },
      { kind: 'gitlab', host: 'gl.example.com', token: 'glpat-B' },
      { kind: 'github', host: 'ghe.example.com', token: 'ghe_C' },
    ]);
    assert.equal(calls.filter((c) => c.endsWith('--hostname github.com')).length, 1);
  });

  it('корневой токен glab для хоста без записи не уходит хосту, и хост доходит до gh как GitHub Enterprise', async () => {
    const creds = await collectGitAuth(
      ['git@ghe.example.com:o/d.git', 'git@gl.example.com:o/c.git'],
      runner(
        {
          'glab config get token --host ghe.example.com': 'ROOT\n',
          'glab config get token --host gl.example.com': 'glpat-B\n',
          'glab config get token --host cyborg-no-such-host.invalid': 'ROOT\n',
          'gh auth token --hostname ghe.example.com': 'ghe_C\n',
        },
        [],
      ),
    );
    assert.deepEqual(creds, [
      { kind: 'github', host: 'ghe.example.com', token: 'ghe_C' },
      { kind: 'gitlab', host: 'gl.example.com', token: 'glpat-B' },
    ]);
  });

  it('токен gh, который он отдаёт и за несуществующий хост, не привязан к хосту и никому не уходит; токен своего хоста уходит', async () => {
    const creds = await collectGitAuth(
      ['git@other.example.com:o/a.git', 'git@ghe.example.com:o/d.git'],
      runner(
        {
          'gh auth token --hostname other.example.com': 'ANY\n',
          'gh auth token --hostname cyborg-no-such-host.invalid': 'ANY\n',
          'gh auth token --hostname ghe.example.com': 'ghe_C\n',
        },
        [],
      ),
    );
    assert.deepEqual(creds, [{ kind: 'github', host: 'ghe.example.com', token: 'ghe_C' }]);
  });

  it('переменные токена github.com снимаются у gh для всех прочих хостов, включая *.ghe.com; у github.com и у glab - нет', async () => {
    const asked = new Map<string, readonly string[]>();
    await collectGitAuth(['git@github.com:o/a.git', 'git@acme.ghe.com:o/b.git'], async (cmd, args, unset) => {
      asked.set(`${cmd} ${args.at(-1) ?? ''}`, unset);
      return { code: cmd === 'gh' ? 0 : 1, stdout: cmd === 'gh' ? `token-${args.at(-1) ?? ''}` : '' };
    });
    const withGithub = [...HOST_AGNOSTIC_TOKEN_ENV, ...GITHUB_COM_TOKEN_ENV];
    assert.deepEqual(Object.fromEntries(asked), {
      'gh github.com': HOST_AGNOSTIC_TOKEN_ENV,
      'glab acme.ghe.com': HOST_AGNOSTIC_TOKEN_ENV,
      'gh acme.ghe.com': withGithub,
      'gh cyborg-no-such-host.invalid': withGithub,
    });
  });

  it('glab спрашивается длинным --host: короткий -h в glab 1.80 и 1.130 - справка с кодом 0', async () => {
    const help = 'Prints the value of a given configuration key.\n\n  USAGE\n    glab config get <key> [--flags]\n';
    const creds = await collectGitAuth(['git@gl.example.com:o/c.git'], runner({ 'glab config get token -h gl.example.com': help, 'glab config get token --host gl.example.com': 'glpat-B\n' }, []));
    assert.deepEqual(creds, [{ kind: 'gitlab', host: 'gl.example.com', token: 'glpat-B' }]);
  });

  it('ответ с пробелом внутри не считается токеном; упавший вызов не роняет сбор', async () => {
    assert.deepEqual(await collectGitAuth(['git@github.com:o/a.git'], runner({ 'gh auth token --hostname github.com': 'not logged in\n' }, [])), []);
    assert.deepEqual(await collectGitAuth(['git@github.com:o/a.git'], () => Promise.reject(new Error('нет gh'))), []);
  });

  it('parseRemote: хост и путь из http, ssh, git и scp-формы; чужая схема, «..» и мусор - null', () => {
    assert.deepEqual(parseRemote('git@GitHub.com:o/a.git'), { host: 'github.com', path: 'o/a' });
    assert.deepEqual(parseRemote('ssh://git@gl.example.com:2222/g/s/p.git'), { host: 'gl.example.com', path: 'g/s/p' });
    assert.deepEqual(parseRemote('https://h.example.com/o/a/'), { host: 'h.example.com', path: 'o/a' });
    for (const url of ['file:///srv/a.git', '/srv/a.git', 'https://h.example.com/o/../a', 'не адрес', 'ftp://h/o/a']) assert.equal(parseRemote(url), null, url);
  });
});

describe('токен Claude', () => {
  it('хранится в хранилище секретов ядра; статус, замена и стирание', async () => {
    const secrets = memorySecrets();
    const store = new ClaudeTokenStore(secrets);
    assert.deepEqual(await store.status(), { set: false, stored: null });
    assert.deepEqual(await store.set(`  ${CLAUDE_TOKEN}\n`), { set: true, stored: 'secrets' });
    assert.equal(secrets.map.get(TOKEN_KEY), CLAUDE_TOKEN);
    assert.equal(await new ClaudeTokenStore(secrets).get(), CLAUDE_TOKEN, 'новый экземпляр читает из хранилища');
    assert.deepEqual(await store.clear(), { set: false, stored: null });
    assert.equal(secrets.map.has(TOKEN_KEY), false);
  });

  it('неверный токен - отказ без изменений; хранилища нет - токена нет, а не падение', async () => {
    const secrets = memorySecrets();
    const store = new ClaudeTokenStore(secrets);
    await store.set(CLAUDE_TOKEN);
    await assert.rejects(store.set('короткий'), /claude setup-token/);
    await assert.rejects(store.set(`${CLAUDE_TOKEN} ${CLAUDE_TOKEN}`), /claude setup-token/);
    assert.equal(await store.get(), CLAUDE_TOKEN);
    const broken = new ClaudeTokenStore({ get: () => Promise.reject(new Error('Unavailable')), set: () => Promise.reject(new Error('Unavailable')), delete: () => Promise.resolve() });
    assert.equal(await broken.get(), null);
  });

  it('команды плагина: токен уходит в секреты ядра и нигде больше - ни в config, ни в state, ни в журнал', async () => {
    const { memoryStore } = await import('@cyborg-harness/testing');
    const config = memoryStore();
    const state = memoryStore();
    await using kernel = await startKernel({ plugins: [PLUGIN_DIR], config: config.store, state: state.store });
    assert.deepEqual(await kernel.run('remote-sessions.claude-token.status'), { set: false, stored: null });
    assert.deepEqual(await kernel.run('remote-sessions.claude-token.set', CLAUDE_TOKEN), { set: true, stored: 'secrets' });
    assert.deepEqual(await kernel.run('remote-sessions.claude-token.status'), { set: true, stored: 'secrets' });
    const secret = [...kernel.secrets.map.entries()].find(([, v]) => v === CLAUDE_TOKEN);
    assert.ok(secret, 'токен в хранилище секретов ядра');
    const where = JSON.stringify([[...config.docs.entries()], [...state.docs.entries()], kernel.journal]);
    assert.equal(where.includes(CLAUDE_TOKEN), false, 'токен в config, state или журнале');
    await assert.rejects(kernel.run('remote-sessions.claude-token.set', 'плохой токен'), /claude setup-token/);
    assert.deepEqual(await kernel.run('remote-sessions.claude-token.clear'), { set: false, stored: null });
    assert.equal(kernel.secrets.map.size, 0);
  });
});

describe('окружение gh и glab', () => {
  it('правила process для gh и glab называют только переменные, которые плагин снимает', () => {
    for (const program of ['gh', 'glab']) {
      const rules = manifest.permissions.process.filter((r) => r.program === program);
      assert.equal(rules.length, 1, program);
      const names = program === 'gh' ? [...GITHUB_COM_TOKEN_ENV, ...HOST_AGNOSTIC_TOKEN_ENV] : HOST_AGNOSTIC_TOKEN_ENV;
      assert.deepEqual(rules[0]?.env, names, `${program}: env`);
    }
    // Кроме них плагин передаёт программам только сокет ssh-agent и только ssh.
    const withEnv = manifest.permissions.process.filter((r) => r.env !== undefined);
    assert.deepEqual(withEnv.map((r) => r.program), ['ssh', 'gh', 'glab']);
    assert.deepEqual(withEnv[0]?.env, ['SSH_AUTH_SOCK']);
  });

  it('выбранное в «Окружении» значение такой переменной до gh и glab не доходит: они получают её пустой', async () => {
    // Слой «Окружения» идёт всем программам плагинов; перекрывает его только значение самого вызова.
    const layer: InlinePlugin = {
      manifest: { id: 'fake-layer', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'env.layer': true } },
      module: {
        async activate(ctx) {
          await ctx.os.envLayer?.set({ set: Object.fromEntries(HOST_AGNOSTIC_TOKEN_ENV.map((name) => [name, `LAYER-${name}`])) });
        },
      },
    };
    await using r = await rig({ repos: true, extraPlugins: [layer] });
    assert.ok(r.repos);
    const seen = path.join(r.box.root, 'seen-env');
    for (const program of ['gh', 'glab']) {
      const file = path.join(r.box.bin, program);
      const values = HOST_AGNOSTIC_TOKEN_ENV.map((name) => `[\${${name}}]`).join('');
      writeFileSync(file, `#!/bin/sh\necho "${program} ${values}" >> '${seen}'\nexit 1\n`);
      chmodSync(file, 0o755);
    }
    r.repos.work.git('remote', 'set-url', 'origin', 'https://ghe.example.invalid/o/a.git');
    // Клон с такого адреса на хосте не получится: доступы собираются раньше.
    await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'env-token' }).catch(() => undefined);
    assert.ok(existsSync(seen), 'gh и glab не спрошены');
    const lines = [...new Set(readFileSync(seen, 'utf8').trim().split('\n'))].sort();
    const empty = '[]'.repeat(HOST_AGNOSTIC_TOKEN_ENV.length);
    assert.deepEqual(lines, [`gh ${empty}`, `glab ${empty}`]);
  });

  it('переменные токена github.com gh получает только при запросе за github.com', async () => {
    const layer: InlinePlugin = {
      manifest: { id: 'fake-layer', version: '1.0.0', engines: { cyborg: '^1' }, permissions: { 'env.layer': true } },
      module: {
        async activate(ctx) {
          await ctx.os.envLayer?.set({ set: Object.fromEntries(GITHUB_COM_TOKEN_ENV.map((name) => [name, `LAYER-${name}`])) });
        },
      },
    };
    await using r = await rig({ repos: true, extraPlugins: [layer] });
    assert.ok(r.repos);
    const seen = path.join(r.box.root, 'seen-env');
    const values = GITHUB_COM_TOKEN_ENV.map((name) => `[\${${name}}]`).join('');
    writeFileSync(path.join(r.box.bin, 'gh'), `#!/bin/sh\necho "$4 ${values}" >> '${seen}'\nexit 1\n`);
    chmodSync(path.join(r.box.bin, 'gh'), 0o755);
    for (const [host, branch] of [['github.com', 'env-com'], ['acme.ghe.com', 'env-tenant']] as const) {
      r.repos.work.git('remote', 'set-url', 'origin', `https://${host}/o/a.git`);
      await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch }).catch(() => undefined);
    }
    const lines = new Set(readFileSync(seen, 'utf8').trim().split('\n'));
    assert.ok(lines.has('github.com [LAYER-GH_TOKEN][LAYER-GITHUB_TOKEN]'), [...lines].join('; '));
    assert.ok(lines.has('acme.ghe.com [][]'), [...lines].join('; '));
  });
});
