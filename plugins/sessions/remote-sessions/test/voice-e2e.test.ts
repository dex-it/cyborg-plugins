// Голос сквозь настоящую цепочку (#80): настоящие `sessions`, `remote-sessions`, демон и ядро, подставной `ssh` (unix -> unix `-R`), подставной `arecord` сессии из демона.
// Вид `voice` играет тест: он отвечает на `start` так, как ответил бы вид после диалога ядра и getUserMedia. Живой микрофон и настоящий вид - вручную (README).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { manifest, rig } from './kit.ts';
import { fileExists, realize, until } from './tunnel-kit.ts';
import type { RigOptions } from './kit.ts';

interface Info {
  resumeId: string;
  sid: string;
}

const PCM = Buffer.from(Array.from({ length: 640 }, (_, i) => i % 251));

async function voiceRig(extra: Partial<RigOptions> = {}) {
  const seen: { view: string; message: { type: string; stream: number } }[] = [];
  const r = await rig({ repos: true, withSessions: true, settings: { voiceHosts: { p1: ['dev1'] } }, onView: (view, message) => void seen.push({ view, message: message as never }), ...extra });
  return { r, seen };
}

/** Что пишет Claude Code: `arecord ... -q -` из bin сессии с CYBORG_MIC. Возвращает вывод и процесс. */
function record(r: Awaited<ReturnType<typeof voiceRig>>['r'], sid: string) {
  const dir = r.cyborg('sessions', sid);
  const child = spawn(path.join(dir, 'bin', 'arecord'), ['-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'raw', '-q', '-'], { env: { ...process.env, CYBORG_MIC: path.join(dir, 'mic.sock'), PATH: '/usr/bin:/bin' } });
  const out: Buffer[] = [];
  let err = '';
  child.stdout.on('data', (d: Buffer) => out.push(d));
  child.stderr.on('data', (d: Buffer) => (err += String(d)));
  const exit = new Promise<number | null>((resolve) => child.on('close', resolve));
  return { child, out: () => Buffer.concat(out), err: () => err, exit };
}

/** Человек выбрал последнюю открытую вкладку: так окно сообщает `sessions` активную (команда `sessions.active`). */
const select = (r: Awaited<ReturnType<typeof voiceRig>>['r']): Promise<unknown> => r.kernel.runOwn('sessions', 'sessions.active', r.kernel.documents.at(-1)?.id);

async function open(r: Awaited<ReturnType<typeof voiceRig>>['r']) {
  assert.ok(r.repos);
  const cwd = r.repos.work.dir;
  const info = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: cwd, branch: 'v1' })) as Info;
  await until('claude на хосте запущен демоном', () => fileExists(r.cyborg('sessions', info.sid, 'mcp.json')));
  const before = r.pty.procs.length;
  await r.kernel.run('sessions.resume', { cwd, agent: 'remote-sessions', resumeId: info.resumeId });
  const proc = r.pty.procs[before];
  assert.ok(proc);
  await select(r);
  return { info, proc };
}

describe('голосовой ввод: цепочка arecord - демон - ssh -R - сокет ядра - вид', () => {
  it('запуск: -R на сокет хоста mic-<id> -> сокет ядра, --mic у клиента; сокет ядра 0600 в каталоге 0700; запись доходит до arecord, конец записи - выход 0', async () => {
    const { r, seen } = await voiceRig();
    await using _r = r;
    const { info, proc } = await open(r);
    const rule = manifest.permissions.launch[1];
    assert.deepEqual(proc.args.slice(0, rule?.args.length), rule?.args);
    const rest = proc.args.slice(rule?.args.length ?? 0);
    assert.match(rest[0] ?? '', /^\/.+\/\.cyborg\/run\/mcp-[0-9a-f]{16}\.sock:127\.0\.0\.1:\d+$/);
    assert.equal(rest[1], '-R');
    const mic = /^(\/.+\/\.cyborg\/run\/mic-[0-9a-f]{16}\.sock):(\/.+\.sock)$/.exec(rest[2] ?? '');
    assert.ok(mic, `спецификация микрофона: ${rest[2] ?? ''}`);
    assert.equal(rest[3], '--');
    assert.match(rest[5] ?? '', / --mic=\/.+\/mic-[0-9a-f]{16}\.sock$/);
    const core = mic[2] ?? '';
    assert.equal(statSync(core).mode & 0o777, 0o600, 'сокет ядра 0600');
    assert.equal(statSync(path.dirname(core)).mode & 0o777, 0o700, 'каталог сокета 0700');

    const term = realize(r, proc);
    await until('терминал сессии на хосте', () => term.out.text.includes('fake-claude ready'));
    await until('сокет микрофона демона и подставной arecord', () => fileExists(r.cyborg('sessions', info.sid, 'mic.sock')) && fileExists(r.cyborg('sessions', info.sid, 'bin', 'arecord')));
    // Демон узнал туннель из hello.mic: у клиента attach он есть.
    await until('сокет микрофона на хосте', () => fileExists(mic[1] ?? ''));

    const rec = record(r, info.sid);
    await until('вид получил start', () => seen.some((s) => s.view === 'voice' && s.message.type === 'start') || rec.err() !== '');
    assert.equal(rec.err(), '');
    const start = seen.find((s) => s.message.type === 'start');
    const stream = start?.message.stream ?? 0;
    await r.kernel.viewPost('remote-sessions', 'voice', { type: 'started', stream, refusal: null });
    await r.kernel.viewPost('remote-sessions', 'voice', { type: 'data', stream, pcm: PCM });
    await until('PCM дошёл до arecord', () => rec.out().equals(PCM));
    await r.kernel.viewPost('remote-sessions', 'voice', { type: 'end', stream });
    assert.equal(await rec.exit, 0, rec.err());
    assert.ok(rec.out().equals(PCM), 'в stdout arecord ровно то, что прислал вид');
    term.child.kill();
    await term.closed;
  });

  it('вкладка не активна: arecord получает отказ с причиной, вид не просят', async () => {
    const { r, seen } = await voiceRig();
    await using _r = r;
    const { info, proc } = await open(r);
    const term = realize(r, proc);
    await until('терминал', () => term.out.text.includes('fake-claude ready'));
    await until('arecord демона', () => fileExists(r.cyborg('sessions', info.sid, 'bin', 'arecord')));
    // Другая вкладка стала активной.
    await r.kernel.run('sessions.create', { cwd: r.repos?.work.dir });
    await select(r);
    const rec = record(r, info.sid);
    assert.equal(await rec.exit, 1);
    assert.match(rec.err(), /вкладка этой сессии в Cyborg не активна/);
    assert.equal(seen.some((s) => s.message.type === 'start'), false);
    term.child.kill();
    await term.closed;
  });

  it('хост без голоса: ни -R микрофона, ни --mic, демон отвечает отказом', async () => {
    const { r } = await voiceRig({ settings: {} });
    await using _r = r;
    const { info, proc } = await open(r);
    assert.equal(proc.args.some((a) => a.includes('mic-')), false);
    const term = realize(r, proc);
    await until('терминал', () => term.out.text.includes('fake-claude ready'));
    await until('arecord демона', () => fileExists(r.cyborg('sessions', info.sid, 'bin', 'arecord')));
    const rec = record(r, info.sid);
    assert.equal(await rec.exit, 1);
    assert.match(rec.err(), /голосовой ввод для этого хоста выключен/);
    term.child.kill();
    await term.closed;
  });
});

