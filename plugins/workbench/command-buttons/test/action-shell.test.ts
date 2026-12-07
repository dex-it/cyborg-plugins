import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { shellTemplateIssues, shownCommand, toShellScript } from '../action-shell.ts';

const TREE = ['path', 'rel', 'dir', 'name', 'root', 'branch', 'pr', 'task'] as const;
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cyborg-action-shell-')); dirs.push(d); return d; };

const script = (template: string, values: Record<string, string>) => {
  const r = toShellScript(template, values, TREE);
  assert.ok(!('refuse' in r), 'refuse' in r ? r.refuse : '');
  return r;
};
const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => existsSync(s));
// Вызов как у действий (ADR-7): шаблон - единственный текст, значения - позиционные параметры.
const run = (shell: string, template: string, values: Record<string, string>, cwd: string) => {
  const { script: s, args } = script(template, values);
  const r = spawnSync(shell, ['-c', s, 'cyborg-action', ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd } });
  return { out: r.stdout, err: r.stderr, code: r.status };
};

describe('Шаблон консольной команды: значения доходят до оболочки данными', () => {
  it('ST-22004 AC-8 одинарные кавычки: замечание при записи и отказ при запуске', () => {
    assert.deepEqual(shellTemplateIssues("echo '{path}'", TREE), ['подстановка внутри одинарных кавычек']);
    assert.deepEqual(toShellScript("echo '{path}'", { path: '/r/a' }, TREE), { refuse: 'подстановка внутри одинарных кавычек' });
    assert.deepEqual(shellTemplateIssues("echo \"'\"{path}", TREE), [], 'одинарная кавычка внутри "..." не открывает контекст');
  });

  it('ST-22004 AC-8 обратные кавычки: замечание при записи и отказ при запуске', () => {
    const t = 'echo `dirname {path}`';
    assert.deepEqual(shellTemplateIssues(t, TREE), ['подстановка внутри обратных кавычек']);
    assert.deepEqual(toShellScript(t, { path: '/r/a' }, TREE), { refuse: 'подстановка внутри обратных кавычек' });
    assert.deepEqual(shellTemplateIssues('echo "`dirname {path}`"', TREE), ['подстановка внутри обратных кавычек']);
    // кавычки в теле обратных кавычек - всё после них под сомнением
    assert.deepEqual(shellTemplateIssues("echo `date +'%F'` {path}", TREE), ['подстановка внутри обратных кавычек']);
    assert.deepEqual(shellTemplateIssues('echo `date` {path}', TREE), [], 'закрытые обратные кавычки без кавычек внутри не мешают');
  });

  for (const shell of SHELLS) {
    it(`ST-22004 AC-9 имя с кавычкой, $(...) и ; - один аргумент, x не создан (${shell})`, () => {
      const cwd = tmp();
      const path = join(cwd, "a b'$(touch x);c.ts");
      const r = run(shell, 'printf "%s|" {path}; printf "%s\\n" "$#"', { path }, cwd);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, path + '|1\n');
      assert.equal(existsSync(join(cwd, 'x')), false);
      const r2 = run(shell, 'echo {path}', { path }, cwd);
      assert.equal(r2.out, path + '\n');
      assert.equal(existsSync(join(cwd, 'x')), false);
    });

    it(`ST-22004 AC-9 имя $(echo pwned) выводится текстом (${shell})`, () => {
      const cwd = tmp();
      const r = run(shell, 'echo {name} "in dq: {name}"', { name: '$(echo pwned)' }, cwd);
      assert.equal(r.out, '$(echo pwned) in dq: $(echo pwned)\n');
      const r2 = run(shell, 'echo {name}', { name: '`touch y`;touch z' }, cwd);
      assert.equal(r2.out, '`touch y`;touch z\n');
      assert.equal(existsSync(join(cwd, 'y')) || existsSync(join(cwd, 'z')), false);
    });

    it(`ST-22004 AC-12 подстановка в теле "$(...)" - ссылка в двойных кавычках (${shell})`, () => {
      const cwd = tmp();
      mkdirSync(join(cwd, 'a b'));
      writeFileSync(join(cwd, 'a b', 'c.ts'), '');
      const t = 'cd "$(dirname {path})" && pwd';
      assert.equal(script(t, { path: 'x' }).script, 'cd "$(dirname "$1")" && pwd');
      const r = run(shell, t, { path: join(cwd, 'a b', 'c.ts') }, cwd);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, join(cwd, 'a b') + '\n');
    });

    it(`ST-22004 AC-10 eval {path} исполняется по воле автора шаблона (${shell})`, () => {
      const cwd = tmp();
      const r = run(shell, 'eval {path}', { path: 'touch made' }, cwd);
      assert.equal(r.code, 0, r.err);
      assert.equal(existsSync(join(cwd, 'made')), true);
    });

    it(`цель п.7.20 конструкции без подстановки внутри разбору не мешают (${shell})`, () => {
      const cwd = tmp();
      // $'...' в dash нет: его разбор проверяется без исполнения
      assert.deepEqual(shellTemplateIssues("echo $'t' {name}", TREE), []);
      const t = 'v=$((1+2)); echo "${HOME:+h}" $v {name} # конец';
      assert.deepEqual(shellTemplateIssues(t, TREE), []);
      const r = run(shell, t, { name: 'a  *' }, cwd);
      assert.equal(r.out, 'h 3 a  *\n');
    });
  }

  it('ST-22004 AC-10 окно согласия показывает шаблон целиком, значения в кавычках только для показа', () => {
    assert.equal(shownCommand('eval {path}', { path: 'touch made' }, TREE), "eval 'touch made'");
    assert.equal(shownCommand('cd "$(dirname {path})" && echo "{name}!"', { path: "/r/a b'c", name: 'n' }, TREE), 'cd "$(dirname \'/r/a b\'\\\'\'c\')" && echo ""\'n\'"!"');
    assert.equal(shownCommand('echo {pr} {other}', {}, TREE), 'echo {pr} {other}');
  });

  it('цель п.7.20 подстановка внутри ${...}, $\'...\', $((...)), комментария - замечание и отказ', () => {
    const cases: [string, string][] = [
      ['echo ${X:-{path}}', 'подстановка внутри ${...}'],
      ['echo "${X:-{path}}"', 'подстановка внутри ${...}'],
      ['echo ${X:-$(echo {path})}', 'подстановка внутри ${...}'],
      ["echo $'{path}'", "подстановка внутри $'...'"],
      ["echo $'\\'{path}'", "подстановка внутри $'...'"],
      ['echo $(({name} + 1))', 'подстановка внутри $((...))'],
      ['echo "$(( (1) + {name} ))"', 'подстановка внутри $((...))'],
      ['echo $((1)+{name})', 'подстановка внутри $((...))'],
      ['(( {name} > 1 )) && echo y', 'подстановка внутри $((...))'],
      ['echo $[a[1]+{name}]', 'подстановка внутри $((...))'],
      ['echo a # {path}', 'подстановка внутри комментария'],
      ['echo a;#{path}', 'подстановка внутри комментария'],
      ['echo "$(echo a # {path})"', 'подстановка внутри комментария'],
    ];
    for (const [t, issue] of cases) {
      assert.deepEqual(shellTemplateIssues(t, TREE), [issue], t);
      assert.deepEqual(toShellScript(t, { path: '/p', name: 'n' }, TREE), { refuse: issue }, t);
    }
    assert.deepEqual(shellTemplateIssues('echo a#{path} $#', TREE), [], '# не в начале слова - не комментарий');
    assert.deepEqual(shellTemplateIssues("echo '{path}' `{name}`", TREE), ['подстановка внутри одинарных кавычек', 'подстановка внутри обратных кавычек']);
  });

  it('цель п.7.20 незакрытый контекст без подстановки - не отказ, с подстановкой - отказ', () => {
    assert.deepEqual(toShellScript('echo {path} "abc', { path: '/p' }, TREE), { script: 'echo "$1" "abc', args: ['/p'] });
    assert.deepEqual(toShellScript("echo {path} 'abc", { path: '/p' }, TREE), { script: "echo \"$1\" 'abc", args: ['/p'] });
    assert.deepEqual(toShellScript("echo 'abc {path}", { path: '/p' }, TREE), { refuse: 'подстановка внутри одинарных кавычек' });
    assert.deepEqual(toShellScript('echo "$(echo {path}', { path: '/p' }, TREE), { script: 'echo "$(echo "$1"', args: ['/p'] });
  });

  it('NFR-22001 номера параметров, двойные кавычки, прочие {...} и экранирование', () => {
    assert.deepEqual(toShellScript('cp {path} "{root}/{name}.bak" {path} {x} \\{rel}', { path: '/r/a', root: '/r', name: 'a', rel: 'a' }, TREE),
      { script: 'cp "$1" "$2/$3.bak" "$1" {x} \\{rel}', args: ['/r/a', '/r', 'a'] });
    assert.deepEqual(toShellScript('echo "{name}1{name}x{name}[0]{name}"', { name: 'n' }, TREE), { script: 'echo "${1}1${1}x${1}[0]$1"', args: ['n'] });
    assert.deepEqual(toShellScript('echo {branch}', {}, TREE), { refuse: 'нет значения {branch}' });
    assert.deepEqual(toShellScript('echo {path}', { path: '/p' }, ['branch', 'pr', 'task']), { script: 'echo {path}', args: [] }, 'имя вне names - как есть');
    assert.deepEqual(toShellScript('diff <(cat {path}) {rel}', { path: '/p', rel: 'q' }, TREE), { script: 'diff <(cat "$1") "$2"', args: ['/p', 'q'] });
  });
});

describe('Шаблон консольной команды: арифметика bash и case в $(...)', () => {
  const BASH = ['/bin/bash', '/bin/sh'].filter((s) => existsSync(s));
  const evil = 'a[$(touch M)]';
  // Запись либо получает отказ, либо её исполнение не создаёт маркер.
  const refusedOrHarmless = (template: string, issue: string) => {
    const r = toShellScript(template, { name: evil, path: evil }, TREE);
    if ('refuse' in r) { assert.equal(r.refuse, issue, template); assert.ok(shellTemplateIssues(template, TREE).includes(issue), template); return; }
    for (const shell of BASH) {
      const cwd = tmp();
      spawnSync(shell, ['-c', r.script, 'cyborg-action', ...r.args], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd } });
      assert.equal(existsSync(join(cwd, 'M')), false, shell + ': ' + template);
    }
    assert.fail('нет отказа: ' + template);
  };

  it('цель п.7.20 операнды -eq/-ne/-lt/-le/-gt/-ge в [[ ... ]] - отказ', () => {
    refusedOrHarmless('[[ {name} -eq 1 ]] && echo y', 'подстановка внутри арифметики [[ ... ]]');
    refusedOrHarmless('[[ -n x && "{name}" -gt 0 ]]', 'подстановка внутри арифметики [[ ... ]]');
    refusedOrHarmless('[[ 1 -le $(echo {name}) ]]', 'подстановка внутри арифметики [[ ... ]]');
  });

  it('цель п.7.20 аргументы let - отказ', () => {
    refusedOrHarmless('let n={name}', 'подстановка внутри арифметики let');
    refusedOrHarmless('x=1 let "n={name}"', 'подстановка внутри арифметики let');
  });

  it('цель п.7.20 declare/typeset/local с -i, в том числе -ri - отказ', () => {
    refusedOrHarmless('declare -i n={name}', 'подстановка внутри арифметики declare -i');
    refusedOrHarmless('declare -ri n={name}', 'подстановка внутри арифметики declare -i');
    refusedOrHarmless('typeset -i n; n={name}', 'подстановка внутри арифметики declare -i');
    refusedOrHarmless('f() { local -i n="{name}"; }; f', 'подстановка внутри арифметики declare -i');
  });

  it('цель п.7.20 индекс массива name[...] в присваивании и аргументе - отказ', () => {
    refusedOrHarmless('a[{name}]=1', 'подстановка внутри арифметики индекса массива');
    refusedOrHarmless('a=(1); printf -v "a[{name}]" x', 'подстановка внутри арифметики индекса массива');
    refusedOrHarmless('a=(1); echo "${a[{name}]}"', 'подстановка внутри ${...}');
  });

  it('цель п.7.20 case ... esac в теле $(...): подстановка после case - отказ', () => {
    const t = 'echo "$(case a in a) printf %s, {name};; esac)"';
    const r = toShellScript(t, { name: 'x y' }, TREE);
    if (!('refuse' in r)) {
      const out = spawnSync('/bin/sh', ['-c', r.script, 'cyborg-action', ...r.args], { encoding: 'utf8' }).stdout;
      assert.equal(out, 'x y,\n', 'значение без кавычек распалось на слова: ' + r.script);
    }
    assert.deepEqual(r, { refuse: 'подстановка после case в $(...)' });
    assert.deepEqual(toShellScript('echo "$(case a in a) echo;; esac) {name}"', { name: '*' }, TREE), { refuse: 'подстановка после case в $(...)' });
    assert.deepEqual(toShellScript('case {name} in a) echo {name};; esac', { name: 'x' }, TREE), { script: 'case "$1" in a) echo "$1";; esac', args: ['x'] }, 'case вне $(...) не мешает');
  });

  for (const shell of ['/bin/bash'].filter((s) => existsSync(s))) {
    it(`NFR-22001 [[ -f ]], let до «;» и ссылки без арифметики исполняются (${shell})`, () => {
      const cwd = tmp();
      writeFileSync(join(cwd, 'a b'), '');
      const r = run(shell, '[[ -f {path} && {name} == x* ]] && let n=2; echo $n {name}', { path: join(cwd, 'a b'), name: 'x[1]' }, cwd);
      assert.equal(r.out, '2 x[1]\n', r.err);
    });
  }
});

describe('Шаблон консольной команды: значение именем переменной', () => {
  const evil = 'a[$(touch M)]';
  const runBash = (template: string, values: Record<string, string>, names: readonly string[] = TREE) => {
    const r = toShellScript(template, values, names);
    if ('refuse' in r) return r;
    const cwd = tmp();
    spawnSync('/bin/bash', ['-c', r.script, 'cyborg-action', ...r.args], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd } });
    return { marker: existsSync(join(cwd, 'M')), script: r.script };
  };
  const refused = (template: string, issue: string) => {
    assert.ok(shellTemplateIssues(template, TREE).includes(issue), template + ': ' + shellTemplateIssues(template, TREE).join(', '));
    const r = runBash(template, { name: 'n', path: 'n' });
    assert.deepEqual(r, { refuse: issue }, template);
  };

  it('NFR-22001 значение с «[» и $(...) либо обратной кавычкой - отказ при сборке скрипта, маркер не создан', () => {
    const places = ['printf -v {name} x', 'read {name} < /dev/null', 'mapfile -t {name} < /dev/null', 'wait -p {name}', '[[ -v {name} ]]', 'test -v {name}', 'declare -n r={name}; echo $r', 'a=([{name}]=1)', 'echo {name}'];
    for (const t of places) {
      const r = runBash(t, { name: evil });
      assert.deepEqual(r, 'refuse' in r ? { refuse: r.refuse } : r, t);
      assert.ok('refuse' in r, t + ': ' + JSON.stringify(r));
    }
    assert.deepEqual(toShellScript('echo {name}', { name: 'a[`touch M`]' }, TREE), { refuse: 'значение {name} похоже на код оболочки' });
    assert.deepEqual(toShellScript('printf -v {name} x', { name: evil }, ['name']), { refuse: 'подстановка внутри имени переменной printf' });
    assert.deepEqual(toShellScript('echo {name}', { name: evil }, TREE), { refuse: 'значение {name} похоже на код оболочки' });
    assert.deepEqual(toShellScript('echo {name}', { name: 'a[1] $HOME' }, TREE), { refuse: 'значение {name} похоже на код оболочки' });
    assert.deepEqual(toShellScript('echo {name}', { name: 'a[1].ts' }, TREE), { script: 'echo "$1"', args: ['a[1].ts'] }, '«[» без $ и ` - данные');
  });

  it('NFR-22001 подстановка на месте имени переменной - отказ, маркер не создан', () => {
    refused('printf -v {name} x', 'подстановка внутри имени переменной printf');
    refused('printf -v "{name}" x', 'подстановка внутри имени переменной printf');
    refused('read -r {name} < /dev/null', 'подстановка внутри имени переменной read');
    refused('unset {name}', 'подстановка внутри имени переменной unset');
    refused('export {name}', 'подстановка внутри имени переменной export');
    refused('readonly {name}', 'подстановка внутри имени переменной readonly');
    refused('mapfile {name} < /dev/null', 'подстановка внутри имени переменной mapfile');
    refused('readarray {name} < /dev/null', 'подстановка внутри имени переменной readarray');
    refused('getopts ab {name}', 'подстановка внутри имени переменной getopts');
    refused('sleep 0 & wait -p {name}', 'подстановка внутри имени переменной wait');
    refused('test -v {name}', 'подстановка внутри имени переменной test');
    refused('[ -v {name} ]', 'подстановка внутри имени переменной [');
    refused('[[ -v {name} ]] && echo y', 'подстановка внутри имени переменной [[ -v ]]');
    refused('declare -n r={name}', 'подстановка внутри имени переменной declare');
    refused('f() { local {name}; }; f', 'подстановка внутри имени переменной local');
    refused('a=([{name}]=1)', 'подстановка внутри арифметики индекса массива');
    refused('echo ok; command read {name} < /dev/null', 'подстановка внутри имени переменной read');
    assert.deepEqual(shellTemplateIssues('printf "%s\\n" {path}; FOO={path} env; echo {name}', TREE), [], 'printf без -v и присваивание перед командой - данные');
  });

  it('NFR-22001 слово команды после снятия кавычек и обратной косой черты: \'le\'t, l\\et, \'decl\'are -i', () => {
    refused("'le't n={name}", 'подстановка внутри арифметики let');
    refused('l\\et n={name}', 'подстановка внутри арифметики let');
    refused('"let" "n={name}"', 'подстановка внутри арифметики let');
    refused("'decl'are -i n; n={name}", 'подстановка внутри арифметики declare -i');
    refused('de\\clare -\\i n; n={name}', 'подстановка внутри арифметики declare -i');
    refused("r\\ead {name} < /dev/null", 'подстановка внутри имени переменной read');
    refused("$'\\x6cet' n={name}", "подстановка внутри аргументов команды с $'...'");
  });
});

describe('Шаблон консольной команды: значение после «=» у export, declare, local', () => {
  it('NFR-22001 export X={path} и local f={path} исполняются, значение доходит данными; declare -n r={x} - отказ', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cyborg-action-shell-'));
    try {
      const path = join(cwd, "a b'$(touch M);*");
      for (const t of ['export X={path}; printf "%s|" "$X"', 'f() { local f={path}; printf "%s|" "$f"; }; f "$@"', 'readonly R={dir}; printf "%s|" "$R"', 'declare -x Y="{path}"; printf "%s|" "$Y"']) {
        const r = toShellScript(t, { path, dir: path }, TREE);
        assert.ok(!('refuse' in r), t + ': ' + JSON.stringify(r));
        const out = spawnSync('/bin/bash', ['-c', r.script, 'cyborg-action', ...r.args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd } });
        assert.equal(out.stdout, path + '|', t + ': ' + out.stderr);
        assert.equal(existsSync(join(cwd, 'M')), false, t);
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
    for (const [t, cmd] of [['declare -n r={name}', 'declare'], ['local -n r={name}', 'local'], ['declare -rn r={name}', 'declare'], ['export {name}', 'export'], ['export {name}=1', 'export'], ['readonly "{name}"=1', 'readonly']]) {
      assert.deepEqual(toShellScript(t, { name: 'x' }, TREE), { refuse: 'подстановка внутри имени переменной ' + cmd }, t);
    }
  });
});
