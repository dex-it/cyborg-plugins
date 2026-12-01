// Зеркало настройки Claude на хосте (FR-17017): настоящее ядро (шлюз fs.read по узким путям манифеста), настоящий демон, подставной ssh.
// Окно «Настройка Claude на хостах», отправка частями, перечень в ~/.cyborg/config.json хоста, снятие, .cyborg-orig, env и MCP по выбору человека.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { mount as mountMirror } from '../ui/mirror.ts';
import { rig, until, type Rig } from './kit.ts';
import { openWindow, show, withDocument } from './ui-kit.ts';

interface Info {
  resumeId: string;
  sid: string;
  notes?: string[];
}

function put(file: string, content: string | object | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
}

/** Настройка оператора в домашнем каталоге песочницы ядра (его и видит `ctx.os.paths.home`). */
function localClaude(r: Rig): string {
  const home = r.kernel.sandbox.root;
  put(path.join(home, '.claude', 'CLAUDE.md'), '# правила оператора\n');
  put(path.join(home, '.claude', 'settings.json'), { env: { FOO: 'bar' }, model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: `${home}/.claude/hooks/stop.sh` }] }] } });
  put(path.join(home, '.claude', 'hooks', 'stop.sh'), '#!/bin/sh\necho stop\n');
  put(path.join(home, '.claude', 'skills', 'big', 'SKILL.md'), 'я'.repeat(1_400_000));
  put(path.join(home, '.claude', '.credentials.json'), { claudeAiOauth: { accessToken: 'SECRET-CRED' } });
  put(path.join(home, '.claude', 'projects', 'p', 'memory', 'MEMORY.md'), 'SECRET-MEMORY');
  put(path.join(home, '.claude', 'history.jsonl'), 'SECRET-HISTORY');
  put(path.join(home, '.claude.json'), {
    mcpServers: {
      web: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer SECRET-W' } },
      tool: { command: 'sh', args: ['-c', 'true'], env: { TOKEN: 'SECRET-T' } },
    },
    oauthAccount: { token: 'SECRET-ACCOUNT' },
  });
  return home;
}

async function create(r: Rig, branch: string): Promise<Info> {
  assert.ok(r.repos);
  return (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch })) as Info;
}

const hostFile = (r: Rig, ...parts: string[]): string => path.join(r.sshHome, '.claude', ...parts);
/** Запуски `ssh` к демону: канал один на хост (`connect.sh`), куски файла идут по нему запросами, а не отдельными `ssh`. */
const rpcCalls = (r: Rig): number => r.sshLog().filter((l) => l.includes('connect.sh') || l.includes('client.sh rpc')).length;

/** Включает зеркало окном, как человек: открыть, дождаться списка, отметить, нажать «Включить». */
async function enable(r: Rig, tick: string[] = []): Promise<void> {
  await withDocument(async () => {
    const opened = await openWindow(r, 'claude-mirror', 'mirror');
    const w = show(mountMirror, opened);
    await until('список файлов', () => w.root.findAll((e) => e.id.startsWith('file-')).length > 0);
    for (const id of tick) {
      const box = w.root.find(id);
      box.checked = true;
      box.fire('change');
    }
    w.root.find('on').click();
    await opened.done;
    w.view.dispose();
  });
}

describe('зеркало настройки Claude: окно и отправка на хост (FR-17017)', () => {
  it('по умолчанию выключено: сессия создаётся, на хосте нет ни файлов ~/.claude, ни перечня зеркала, заметок об отправке нет', async () => {
    await using r = await rig({ repos: true, selected: true });
    localClaude(r);
    const info = await create(r, 'mirror-off');
    assert.equal(existsSync(hostFile(r, 'CLAUDE.md')), false);
    assert.equal(existsSync(r.cyborg('config.json')), false);
    assert.equal((info.notes ?? []).some((n) => n.includes('настройка Claude')), false);
    const preview = (await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.preview')) as { enabled: boolean };
    assert.equal(preview.enabled, false);
  });

  it('окно показывает, что уйдёт; включение окном; сессия: файлы на хосте частями (несколько вызовов ssh), перечень в config.json, секретов нет; env и MCP только отмеченные', async () => {
    await using r = await rig({ repos: true, selected: true });
    localClaude(r);
    put(path.join(r.sshHome, '.claude', 'CLAUDE.md'), 'свой файл хоста');
    await withDocument(async () => {
      const opened = await openWindow(r, 'claude-mirror', 'mirror');
      const w = show(mountMirror, opened);
      await until('список файлов', () => w.root.findAll((e) => e.id.startsWith('file-')).length > 0);
      const shown = w.root.findAll((e) => e.id.startsWith('file-')).map((e) => e.id.slice(5)).sort();
      assert.deepEqual(shown, ['CLAUDE.md', 'hooks/stop.sh', 'settings.json', 'skills/big/SKILL.md']);
      assert.match(w.root.find('state').textContent, /выключено/);
      const labels = w.root.find('optional').findAll((e) => e.tagName === 'SPAN').map((e) => e.textContent).join('\n');
      assert.match(labels, /web: https:\/\/mcp\.example\.com/);
      assert.match(labels, /tool: sh -c true/);
      assert.equal(JSON.stringify(opened.commands).includes('SECRET'), false);
      for (const id of ['mcp-web', 'env-FOO']) {
        assert.equal(w.root.find(id).checked, false, `${id}: по умолчанию не отмечено`);
      }
      const web = w.root.find('mcp-web');
      web.checked = true;
      web.fire('change');
      w.root.find('on').click();
      await opened.done;
      w.view.dispose();
    });
    const before = rpcCalls(r);
    const info = await create(r, 'mirror-on');
    const calls = rpcCalls(r) - before;
    assert.ok(calls <= 1, `файл больше мегабайта идёт запросами по одному каналу, не отдельными ssh: запусков ${String(calls)}`);
    assert.equal(readFileSync(hostFile(r, 'CLAUDE.md'), 'utf8'), '# правила оператора\n');
    assert.equal(readFileSync(hostFile(r, 'CLAUDE.md.cyborg-orig'), 'utf8'), 'свой файл хоста', 'прежний файл хоста сохранён');
    assert.equal(readFileSync(hostFile(r, 'skills', 'big', 'SKILL.md'), 'utf8'), 'я'.repeat(1_400_000), 'куски собраны без потерь');
    assert.match(readFileSync(hostFile(r, 'hooks', 'stop.sh'), 'utf8'), /echo stop/);
    const settings = JSON.parse(readFileSync(hostFile(r, 'settings.json'), 'utf8')) as { env?: unknown; model: string; hooks: { Stop: { hooks: { command: string }[] }[] } };
    assert.equal(settings.model, 'opus');
    assert.equal('env' in settings, false);
    assert.equal(settings.hooks.Stop[0]?.hooks[0]?.command, '$HOME/.claude/hooks/stop.sh');
    const listed = JSON.parse(readFileSync(r.cyborg('config.json'), 'utf8')) as { hash: string; files: string[] };
    assert.deepEqual(listed.files.sort(), ['CLAUDE.md', 'hooks/stop.sh', 'settings.json', 'skills/big/SKILL.md']);
    assert.match(listed.hash, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(r.cyborg('config-stage')), false, 'промежуточный каталог убран');
    for (const never of [hostFile(r, '.credentials.json'), hostFile(r, 'history.jsonl'), hostFile(r, 'projects')]) assert.equal(existsSync(never), false, never);
    await until('mcp.json сессии', () => existsSync(r.cyborg('sessions', info.sid, 'mcp.json')));
    const mcp = readFileSync(r.cyborg('sessions', info.sid, 'mcp.json'), 'utf8');
    assert.deepEqual(Object.keys((JSON.parse(mcp) as { mcpServers: object }).mcpServers).sort(), ['cyborg', 'web']);
    for (const secret of ['SECRET-W', 'SECRET-T', 'SECRET-CRED', 'SECRET-MEMORY', 'SECRET-HISTORY', 'SECRET-ACCOUNT']) assert.equal(mcp.includes(secret), false, secret);
    assert.equal(r.sshLog().some((l) => l.includes('SECRET')), false, 'в аргументах ssh секретов нет');
    // Тот же хэш: вторая сессия настройку не шлёт.
    const again = rpcCalls(r);
    await create(r, 'mirror-on-2');
    assert.equal(rpcCalls(r) - again, 0, 'канал уже открыт, зеркало на хосте актуально, части не повторяются');
  });

  it('включение принимает только показанную подпись: ~/.claude изменился после показа - отказ; выбор по умолчанию пуст', async () => {
    await using r = await rig({ repos: true, selected: true });
    const home = localClaude(r);
    const shown = (await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.preview')) as { seen: string };
    put(path.join(home, '.claude', 'CLAUDE.md'), '# изменено после показа');
    await assert.rejects(r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.set', true, shown.seen, [], []), /изменилось/);
    const after = (await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.preview')) as { enabled: boolean; seen: string };
    assert.equal(after.enabled, false);
    const ok = (await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.set', true, after.seen, ['нет-такого'], ['нет'])) as { enabled: boolean; mcp: { selected: boolean }[] };
    assert.equal(ok.enabled, true);
    assert.deepEqual(ok.mcp.map((m) => m.selected), [false, false], 'отмеченное, которого нет в настройке, отброшено');
  });

  it('выключение снимает: следующая сессия удаляет отправленные файлы с хоста и возвращает прежний файл хоста; хост без зеркала выключение не трогает', async () => {
    await using r = await rig({ repos: true, selected: true });
    localClaude(r);
    put(path.join(r.sshHome, '.claude', 'CLAUDE.md'), 'свой файл хоста');
    const p = (await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.preview')) as { seen: string };
    await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.set', true, p.seen, [], []);
    await create(r, 'mirror-a');
    assert.equal(readFileSync(hostFile(r, 'CLAUDE.md'), 'utf8'), '# правила оператора\n');
    await r.kernel.runOwn('remote-sessions', 'remote-sessions.mirror.set', false, p.seen, [], []);
    await create(r, 'mirror-b');
    assert.equal(readFileSync(hostFile(r, 'CLAUDE.md'), 'utf8'), 'свой файл хоста', 'прежний файл хоста возвращён');
    assert.equal(existsSync(hostFile(r, 'hooks', 'stop.sh')), false, 'снятый файл удалён на хосте');
    assert.equal(existsSync(hostFile(r, 'skills', 'big', 'SKILL.md')), false);
    for (const dir of ['hooks', 'skills', 'commands', 'agents', 'output-styles', 'bin']) assert.equal(existsSync(hostFile(r, dir)), false, `пустого каталога ${dir}, которого на хосте не было до включения, не остаётся`);
    assert.deepEqual((JSON.parse(readFileSync(r.cyborg('config.json'), 'utf8')) as { files: string[] }).files, []);
  });

  it('права манифеста узкие: ни ~/.claude целиком, ни .credentials.json, projects, истории, ни домашнего каталога; названы только пути зеркала', () => {
    const fsRead = (JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'manifest.json'), 'utf8')) as { permissions: { 'fs.read': string[] } }).permissions['fs.read'];
    for (const never of ['~/.claude', '~/.claude/.credentials.json', '~/.claude/projects', '~/.claude/history.jsonl', '~', '~/**']) assert.equal(fsRead.includes(never), false, never);
    assert.deepEqual(
      fsRead.filter((p) => p !== 'workspace').sort(),
      ['~/.claude.json', ...['CLAUDE.md', 'agents', 'bin', 'commands', 'hooks', 'output-styles', 'plugins/known_marketplaces.json', 'settings.json', 'skills'].map((n) => `~/.claude/${n}`)].sort(),
    );
  });
});
