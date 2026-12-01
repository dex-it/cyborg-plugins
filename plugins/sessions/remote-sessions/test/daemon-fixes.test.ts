// Правки демона (assets/agentd/agentd.js.txt) по итогам проверки: причина падения claude, уборка завершённых сессий, пути без хоста, зеркало без пустых каталогов.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { bundle, rig, until, type Rig } from './kit.ts';


interface Info {
  resumeId: string;
  sid: string;
  cwd: string;
}

const instanceOf = (r: Rig): string => String(([...r.state.docs.values()].map((d) => JSON.stringify(d)).join('').match(/"instance":"([0-9a-f-]{36})"/) ?? [])[1]);

/** Список демона по `rpc`: записи сессии `sid`. */
async function listed(r: Rig, sid: string): Promise<{ sid: string; exited?: boolean }[]> {
  const v = (await bundle()).version;
  const input = '{"type":"hello","proto":2,"instance":"x","rid":1}\n{"type":"list","rid":2}\n';
  const lines = r.box.run('ssh', ['--', 'dev1', `sh .cyborg/agentd/${v}/client.sh rpc`], { input }).stdout.trim().split('\n');
  return ((JSON.parse(lines[1] ?? '{}') as { sessions?: { sid: string; exited?: boolean }[] }).sessions ?? []).filter((x) => x.sid === sid);
}

/** Клиент `attach` вкладки: забирает сессию у канала плагина (тот же экземпляр) и копит вывод. */
async function attach(r: Rig, sid: string): Promise<{ out(): string; kill(): void }> {
  const v = (await bundle()).version;
  const child = spawn(path.join(r.box.bin, 'ssh'), ['--', 'dev1', `sh .cyborg/agentd/${v}/client.sh attach ${sid} ${instanceOf(r)} 80 24`], { env: r.box.env, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  return { out: () => out, kill: () => void child.kill('SIGKILL') };
}

describe('демон хоста: причина падения claude, уборка, пути, зеркало', () => {
  it('claude упал при старте: вкладка получает последние строки вывода как причину («код 1: ...»), а не голый код', async () => {
    await using r = await rig({ repos: true, toolboxEnv: { FAKE_CLAUDE_FAIL: 'Error: invalid API key' } });
    assert.ok(r.repos);
    const info = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'fail-1' })) as Info;
    const tab = await attach(r, info.sid);
    await until('вкладка получила конец сессии', () => tab.out().includes('завершена'), 20_000);
    tab.kill();
    assert.match(tab.out(), /\[сессия на хосте завершена, код 1: [^\]]*invalid API key\]/);
  });

  it('завершённая сессия без вкладки не висит в списке демона: после close она снята и из list, и с диска', async () => {
    await using r = await rig({ repos: true, toolboxEnv: { FAKE_CLAUDE_FAIL: 'boom' } });
    assert.ok(r.repos);
    const info = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'fail-2' })) as Info;
    // Вкладка взяла сессию и закрылась до падения claude: некому доставить выход, запись остаётся в списке демона.
    const tab = await attach(r, info.sid);
    await until('вкладка получила первый вывод', () => tab.out().length > 0, 20_000);
    tab.kill();
    await until('claude упал, запись осталась', async () => (await listed(r, info.sid))[0]?.exited === true, 20_000);
    await r.call('remote-sessions.close', info.resumeId, false);
    assert.equal((await listed(r, info.sid)).length, 0, 'завершённая сессия снята из списка демона');
    assert.equal(existsSync(r.cyborg('work', info.sid)), false);
  });

  it('purge завершённой сессии не отказывает «сессия работает»', async () => {
    await using r = await rig({ repos: true, toolboxEnv: { FAKE_CLAUDE_FAIL: 'boom' } });
    assert.ok(r.repos);
    const info = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'fail-3' })) as Info;
    const tab = await attach(r, info.sid);
    await until('вкладка получила первый вывод', () => tab.out().length > 0, 20_000);
    tab.kill();
    await until('claude упал, запись осталась', async () => (await listed(r, info.sid))[0]?.exited === true, 20_000);
    const res = (await r.call('remote-sessions.purge', 'p1', 'dev1', [info.sid], true)) as { sid: string; error?: string }[];
    assert.equal(res[0]?.error, undefined);
    assert.equal(existsSync(r.cyborg('work', info.sid)), false);
  });

  it('чтение несуществующего файла: ошибка называет путь относительно клона и не содержит абсолютного пути хоста', async () => {
    await using r = await rig({ repos: true });
    assert.ok(r.repos);
    const info = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'feat/err' })) as Info;
    await until('клон готов', () => existsSync(path.join(info.cwd, 'README.md')));
    let message = '';
    await r.call('remote-sessions.fs', info.resumeId, 'read', `${info.cwd}/нет-такого.txt`).then(
      (v) => (message = JSON.stringify(v)),
      (e: unknown) => (message = e instanceof Error ? e.message : String(e)),
    );
    assert.match(message, /нет-такого\.txt/);
    assert.equal(message.includes(r.sshHome), false, message);
    assert.equal(message.includes(info.cwd), false, message);
  });
});
