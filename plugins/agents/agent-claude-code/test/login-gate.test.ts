// Перенос test/login-gate.test.ts ai-cyborg (ai-cyborg#123): те же подставной claude, ввод и утверждения, поменялся путь импорта.
// Сверх него - те же случаи через описание запуска плагина и сверка правил обоих манифестов с кодом.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LAUNCH_SCRIPT, LOGIN_GATE } from '../args.ts';
import { bare, manifest, PLUGIN_DIR, rig as kernelRig } from './kit.ts';
import { PRELAUNCH_GATE } from '../../../sessions/sessions/prelaunch.ts';

function rig(t: { after: (fn: () => void) => void }, loggedIn: boolean | 'broken') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls.log');
  const status = loggedIn === 'broken' ? 'exit 1' : `printf '{\\n  "loggedIn": ${loggedIn},\\n  "apiProvider": "firstParty"\\n}\\n'`;
  fs.writeFileSync(path.join(dir, 'claude'), `#!/bin/sh\necho "$*" >> "${log}"\n[ "$1 $2" = "auth status" ] && { ${status}; }\nexit 0\n`, { mode: 0o755 });
  return (input: string, env: Record<string, string> = {}, script = `${LOGIN_GATE}\nexec claude --session`, args: string[] = []) => {
    const clean = { ...process.env };
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete clean[name];
    const r = spawnSync('/bin/sh', ['-c', script, ...args], { input, encoding: 'utf8', env: { ...clean, PATH: `${dir}:${process.env.PATH}`, ...env } });
    return { code: r.status, out: r.stdout, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  };
}

describe('проверка входа перед запуском локальной сессии', () => {
  it('залогинен - сессия запускается сразу, без вопроса', (t) => {
    const r = rig(t, true)('');
    assert.deepEqual(r.calls, ['auth status --json', '--session']);
    assert.equal(r.out, '');
  });

  it('не залогинен - вопрос, Enter запускает вход, после входа - сессия', (t) => {
    const r = rig(t, false)('\n');
    assert.match(r.out, /не залогинен/);
    assert.deepEqual(r.calls, ['auth status --json', 'auth login', '--session']);
  });

  it('не залогинен и ввод закрыт - сессия не запускается', (t) => {
    const r = rig(t, false)('');
    assert.equal(r.code, 1);
    assert.deepEqual(r.calls, ['auth status --json']);
  });

  it('токен в окружении - проверки нет', (t) => {
    const r = rig(t, false)('', { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-x' });
    assert.deepEqual(r.calls, ['--session']);
  });

  it('проверка сломалась - запуск не держит', (t) => {
    const r = rig(t, 'broken')('');
    assert.deepEqual(r.calls, ['auth status --json', '--session']);
  });
});

describe('проверка входа в запуске плагина', () => {
  it('продолжение без входа: приглашение, вход и claude с --resume', async (t) => {
    await using k = await kernelRig();
    const spec = await k.agent.launch({ sessionId: 'g1', cwd: k.cwd, resumeId: 'r-1' });
    assert.equal(spec.args[1], `${LOGIN_GATE}\nexec claude --settings "$CYBORG_SETTINGS" "$@"`);
    const r = rig(t, false)('\n', { CYBORG_SETTINGS: 's.json' }, spec.args[1], bare(spec.args).slice(2));
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, ['auth status --json', 'auth login', '--settings s.json --resume r-1']);
  });

  it('правило launch агента и правило pty плагина sessions - ровно скрипт кода', () => {
    type Rule = { program: string; args: string[]; env?: string[]; deny?: string[] };
    const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as { permissions: { pty: Rule[] } };
    const consumer = read(path.join(PLUGIN_DIR, '..', '..', 'sessions', 'sessions', 'manifest.json')).permissions.pty.filter((rule) => rule.program === '$SHELL');
    const [provider, gated] = manifest.permissions.launch as Rule[];
    assert.deepEqual(provider?.args, ['-lc', LAUNCH_SCRIPT, 'cyborg']);
    // Второе правило запуска - тот же скрипт с командой проекта впереди (FR-21018): переменная с командой названа только в нём, запреты флагов те же.
    assert.deepEqual(gated?.args, ['-lc', `${PRELAUNCH_GATE}\n${LAUNCH_SCRIPT}`, 'cyborg']);
    assert.deepEqual(gated?.env, [...(provider?.env ?? []), 'CYBORG_PRELAUNCH']);
    assert.deepEqual(consumer[1]?.deny, consumer[0]?.deny);
    // Последнее правило с `$SHELL` - вкладка обычной оболочки: оно ровно то, что объявил `agent-shell`, других нет.
    const [shell] = (JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, '..', 'agent-shell', 'manifest.json'), 'utf8')) as { permissions: { launch: { args: string[] }[] } }).permissions.launch;
    assert.deepEqual(shell?.args, ['-i', '-l']);
    assert.deepEqual(consumer.map((rule) => rule.args), [['-lc', LAUNCH_SCRIPT, 'cyborg'], gated?.args, shell?.args]);
  });
});
