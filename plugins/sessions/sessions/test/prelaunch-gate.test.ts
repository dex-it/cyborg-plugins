// Скрипт команды перед запуском claude в настоящих bash и zsh: перенос блока «команда перед запуском Claude в …» test/prelaunch.test.ts ai-cyborg.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { direnvCommand } from '../../../workbench/managed-env/prelaunch.ts';
import { PRELAUNCH_GATE } from '../prelaunch.ts';

const tmp = (t: TestContext): string => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-prelaunch-gate-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0;

for (const shell of ['bash', ...(hasZsh ? ['zsh'] : [])]) {
  describe(`команда перед запуском Claude в ${shell}`, () => {
    const run = (dir: string, command: string, input = '', env: Record<string, string> = {}) => {
      const script = `${PRELAUNCH_GATE}\nprintf 'CLAUDE args=%s pwd=%s foo=%s pre=%s\\n' "$*" "$PWD" "$FOO" "$CYBORG_PRELAUNCH"; sh -c 'printf "CHILD foo=%s pre=%s\\n" "$FOO" "$CYBORG_PRELAUNCH"'`;
      const r = spawnSync(shell, ['-c', script, 'cyborg', '--resume', 'id'], { cwd: dir, input, encoding: 'utf8', env: { ...process.env, FOO: 'managed', ...env, CYBORG_PRELAUNCH: command } });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };

    it('переменные команды доходят до claude и сильнее окружения запуска; сама команда в его окружение не уходит', (t) => {
      const dir = tmp(t);
      const r = run(dir, 'export FOO="от команды"');
      assert.equal(r.out, `CLAUDE args=--resume id pwd=${dir} foo=от команды pre=\nCHILD foo=от команды pre=\n`);
    });

    it('подключённый файл не видит аргументов claude и не меняет их, каталог сессии возвращается, set -e и set -u не остаются', (t) => {
      const dir = tmp(t);
      writeFileSync(path.join(dir, 'lib.sh'), 'export FOO="n=$#"\nset -- x y\ncd /\nset -eu\n');
      const r = run(dir, '. ./lib.sh');
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, `CLAUDE args=--resume id pwd=${dir} foo=n=0 pre=\nCHILD foo=n=0 pre=\n`);
    });

    it('ошибка команды - код и вопрос; Enter запускает claude, закрытый ввод - нет', (t) => {
      const dir = tmp(t);
      const go = run(dir, 'echo причина >&2; (exit 7)', '\n');
      assert.match(go.out, /завершилась с ошибкой \(код 7\)[\s\S]*Enter - всё равно запустить[\s\S]*CLAUDE args=--resume id/);
      assert.match(go.err, /причина/);
      const stop = run(dir, 'false');
      assert.equal(stop.code, 1);
      assert.doesNotMatch(stop.out, /CLAUDE/);
    });

    it('синтаксическая ошибка и неизвестная программа не запускают claude молча', (t) => {
      for (const bad of ['if', 'cyborg-no-such-program']) assert.doesNotMatch(run(tmp(t), bad).out, /CLAUDE/, bad);
    });

    it('кнопка direnv: окружение .envrc загружается, отказ direnv становится ошибкой команды', (t) => {
      const dir = tmp(t);
      const direnv = (body: string) => writeFileSync(path.join(dir, 'direnv'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const env = { PATH: `${dir}:${process.env.PATH}` };
      direnv(`[ "$*" = "export ${shell}" ] && echo "export FOO=\\$'из envrc';"`);
      assert.match(run(dir, direnvCommand(`/bin/${shell}`), '', env).out, /foo=из envrc/);
      direnv('echo "direnv: error .envrc is blocked" >&2; exit 1');
      const blocked = run(dir, direnvCommand(`/bin/${shell}`), '', env);
      assert.match(blocked.out, /код 1/);
      assert.doesNotMatch(blocked.out, /CLAUDE/);
    });
  });
}
