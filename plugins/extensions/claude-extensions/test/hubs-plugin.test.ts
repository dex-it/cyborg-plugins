// Хабы и статистика на настоящем ядре: чтение хаба с подставного сервера (подменён только транспорт, права `net` проверяет ядро), отказ адресам этого компьютера
// и частной сети, переадресации, список хабов в данных плагина, статистика по журналам сессий.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type dns from 'node:dns';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { hostProblem } from '../address.ts';
import { MAX_KEYS_PER_FILE, newest, UsageStore } from '../extensions-usage.ts';
import { HubStore, hubUrlProblem } from '../hubs.ts';
import { gatewayFetch } from '../net.ts';
import { sha256Hex } from '../sha256.ts';
import type { Hub, HubContent, UsageReply } from '../shared.ts';
import { rig, type Rig } from './kit.ts';
import { nodeFs } from './node-fs.ts';

const HUB = JSON.stringify({ name: 'h', marketplaces: [{ name: 'team', description: 'Магазин команды', source: { source: 'github', repo: 'o/team' } }] });

/** Подставной сервер: адрес -> ответ; все обращения записываются. */
function server(routes: Record<string, () => Response>) {
  const seen: string[] = [];
  const fetch = (async (url: URL) => {
    seen.push(url.href);
    return routes[url.href]?.() ?? new Response('нет', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { seen, fetch };
}

async function addHub(t: Rig, url: string): Promise<Hub> {
  const outcome = (await t.run('claude-extensions.hubs-change', { op: 'add', name: 'Команда', url })) as { hubs?: Hub[]; error?: string };
  assert.equal(outcome.error, undefined);
  return outcome.hubs!.at(-1)!;
}

const fetchOf = (t: Rig, id: string) => t.run('claude-extensions.hubs-fetch', id, false) as Promise<HubContent>;

describe('хаб на подставном сервере', () => {
  it('читается, когда человек разрешил хост; список переживает вызовы и лежит в данных плагина', async () => {
    const net = server({ 'https://hubs.example.com/hub.json': () => new Response(HUB) });
    await using t = await rig({ hubHosts: ['hubs.example.com'], os: { fetch: net.fetch } });
    const hub = await addHub(t, 'https://hubs.example.com/hub.json');
    const list = (await t.run('claude-extensions.hubs-list')) as Hub[];
    assert.deepEqual(list.map((h) => h.id), ['anthropic', 'dex-it', 'github-top', 'github-topic', hub.id]);
    const content = await fetchOf(t, hub.id);
    assert.deepEqual(content.entries.map((e) => [e.name, e.source]), [['team', 'o/team']]);
    assert.deepEqual(net.seen, ['https://hubs.example.com/hub.json']);
  });

  it('неразрешённый хост в сеть не уходит, а причина говорит, где его разрешить', async () => {
    const net = server({});
    await using t = await rig({ os: { fetch: net.fetch } });
    const hub = await addHub(t, 'https://hubs.example.com/hub.json');
    assert.match((await fetchOf(t, hub.id)).error ?? '', /hubs\.example\.com не разрешён.*hubHosts/);
    assert.deepEqual(net.seen, []);
  });

  it('локальный и частный адрес отклоняется при добавлении, даже если человек разрешил хост', async () => {
    const net = server({});
    await using t = await rig({ hubHosts: ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.1', 'nas.local', '[::1]'], os: { fetch: net.fetch } });
    for (const url of ['https://localhost/h.json', 'https://127.0.0.1/h.json', 'https://10.0.0.5/h.json', 'https://192.168.1.1/h.json', 'https://nas.local/h.json', 'https://[::1]/h.json', 'https://2130706433/h.json']) {
      const outcome = (await t.run('claude-extensions.hubs-change', { op: 'add', name: 'X', url })) as { error?: string };
      assert.match(outcome.error ?? '', /этот компьютер или в частную сеть/, url);
    }
    assert.equal(((await t.run('claude-extensions.hubs-list')) as Hub[]).length, 4);
    assert.deepEqual(net.seen, []);
  });

  it('переадресация проверяется на каждом шаге: на локальный адрес и на чужой хост запрос не уходит', async () => {
    const to = (location: string) => () => new Response(null, { status: 302, headers: { location } });
    const net = server({
      'https://hubs.example.com/local': to('https://127.0.0.1/secret'),
      'https://hubs.example.com/foreign': to('https://evil.example.org/h.json'),
      'https://hubs.example.com/plain': to('http://hubs.example.com/h.json'),
      'https://hubs.example.com/loop': to('/loop'),
      'https://hubs.example.com/moved': to('/hub.json'),
      'https://hubs.example.com/hub.json': () => new Response(HUB),
    });
    await using t = await rig({ hubHosts: ['hubs.example.com', '127.0.0.1'], os: { fetch: net.fetch } });
    const error = async (name: string) => (await fetchOf(t, (await addHub(t, `https://hubs.example.com/${name}`)).id)).error ?? '';
    assert.match(await error('local'), /этот компьютер или в частную сеть/);
    assert.match(await error('foreign'), /evil\.example\.org не разрешён/);
    assert.match(await error('plain'), /не на https/);
    assert.match(await error('loop'), /переадресаций/);
    assert.deepEqual(net.seen.filter((u) => !u.startsWith('https://hubs.example.com/')), []);
    assert.equal((await fetchOf(t, (await addHub(t, 'https://hubs.example.com/moved')).id)).entries.length, 1);
  });

  it('имя разрешённого хоста, которое DNS ведёт на этот компьютер или в частную сеть, отклоняет ядро до соединения', async () => {
    // Транспорт ядра настоящий, подменён только резолв: без признака publicOnly соединение дошло бы до этого сервера.
    let connections = 0;
    const inner = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => inner.listen(0, '127.0.0.1', resolve));
    const host = `hubs.example.com:${(inner.address() as AddressInfo).port}`;
    const lookup = ((_name: string, options: { all?: boolean }, done: (error: Error | null, result: unknown, family?: number) => void) =>
      options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)) as unknown as typeof dns.lookup;
    try {
      await using t = await rig({ hubHosts: [host], os: { lookup } });
      const error = (await fetchOf(t, (await addHub(t, `https://${host}/hub.json`)).id)).error ?? '';
      assert.match(error, /этот компьютер или в частную сеть/);
      assert.doesNotMatch(error, /hubHosts/);
      assert.equal(connections, 0);
    } finally {
      inner.close();
    }
  });

  it('признак publicOnly стоит на первом запросе и на каждом шаге переадресации', async () => {
    const seen: [string, boolean | undefined][] = [];
    const fetch = gatewayFetch({
      fetch: async (url, request) => {
        seen.push([url, request?.publicOnly]);
        return url.endsWith('/hub.json') ? { status: 200, headers: {}, body: HUB } : { status: 302, headers: { location: url.endsWith('/a') ? '/b' : '/hub.json' }, body: '' };
      },
    });
    await fetch('https://hubs.example.com/a', { timeoutMs: 1000 });
    assert.deepEqual(seen, [
      ['https://hubs.example.com/a', true],
      ['https://hubs.example.com/b', true],
      ['https://hubs.example.com/hub.json', true],
    ]);
  });

  it('поиск по теме идёт на GitHub без разрешения человека', async () => {
    const net = server({});
    await using t = await rig({ os: { fetch: net.fetch } });
    assert.match((await fetchOf(t, 'github-topic')).error ?? '', /404/);
    assert.ok(net.seen[0]?.startsWith('https://api.github.com/search/repositories?'));
  });

  it('неизвестный хаб - отказ, негодная операция - причина в ответе', async () => {
    await using t = await rig();
    await assert.rejects(fetchOf(t, 'нет'), /Такого хаба нет/);
    assert.deepEqual(await t.run('claude-extensions.hubs-change', { op: 'remove', id: 'anthropic' }), { error: 'Встроенный хаб не удаляется, его можно отключить' });
  });
});

describe('адрес хаба', () => {
  it('свой компьютер, частные и служебные сети - отказ; общие имена и адреса - нет', () => {
    const local = ['localhost', 'a.localhost', 'intranet', 'x.internal', 'x.home.arpa', 'x.lan', 'localhost.', '0.0.0.0', '100.64.0.1', '169.254.169.254', '172.31.0.1', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '[::]', '[::ffff:7f00:1]', '[fc00::1]', '[fe80::1]', '[2001:db8::1]', '[2001::1]', '[2002:7f00:1::]', '[64:ff9b::1]', '[ff02::1]'];
    for (const host of local) assert.ok(hostProblem(host), host);
    for (const host of ['example.com', 'raw.githubusercontent.com', '8.8.8.8', '172.32.0.1', '192.169.0.1', '100.128.0.1', '[2606:4700::1111]', '[2001:4860::8888]']) assert.equal(hostProblem(host), null, host);
    assert.match(hubUrlProblem('https://0x7f.1/h.json') ?? '', /частную сеть/);
  });

  it('идентификатор хаба совпадает с тем, что считал ai-cyborg (sha256)', () => {
    for (const text of ['', 'https://example.com/hub.json', 'https://пример.рф/хаб.json', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(200)]) {
      assert.equal(sha256Hex(text), createHash('sha256').update(text).digest('hex'), String(text.length));
    }
    const stored = JSON.stringify({ custom: [{ name: 'H', url: 'https://example.com/h.json' }], disabled: [`h${createHash('sha256').update('https://example.com/h.json').digest('hex').slice(0, 10)}`] });
    assert.equal(new HubStore({ read: () => stored, write: () => undefined }).list()[4]?.enabled, false);
  });
});

describe('статистика вызовов', () => {
  const call = (skill: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-10-30T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] } });

  it('считается по журналам сессий Claude Code командой плагина', async () => {
    await using t = await rig();
    const dir = path.join(t.home, '.claude', 'projects', '-w');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'a.jsonl'), `${call('own-skill')}\n${call('own-skill')}\n`);
    const reply = (await t.run('claude-extensions.usage')) as UsageReply;
    assert.equal(reply.files, 1);
    assert.equal(reply.calls['/own-skill']?.count, 2);
    assert.equal(reply.error, undefined);
  });

  it('строка длиннее куска чтения и многобайтовые символы не сбивают смещение; кэш забывает удалённые журналы и ограничен', async () => {
    await using t = await rig();
    const projects = path.join(t.home, 'projects');
    mkdirSync(projects);
    const file = path.join(projects, 'big.jsonl');
    const cache = path.join(t.home, 'cache', 'usage.json');
    const long = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'я'.repeat(900_000) }, { type: 'tool_use', name: 'Skill', input: { skill: 'big' } }] } });
    const many = JSON.stringify({ type: 'assistant', message: { content: Array.from({ length: MAX_KEYS_PER_FILE + 20 }, (_, i) => ({ type: 'tool_use', name: 'Skill', input: { skill: `s${String(i)}` } })) } });
    writeFileSync(file, `${long}\n${call('хвост')}\n`);
    const store = new UsageStore(projects, cache, nodeFs);
    assert.deepEqual(Object.keys((await store.read()).calls).sort(), ['/big', '/хвост']);
    writeFileSync(file, `${long}\n${call('хвост')}\n${call('хвост')}\n`);
    assert.equal((await store.read()).calls['/хвост']?.count, 2);
    writeFileSync(path.join(projects, 'many.jsonl'), `${many}\n`);
    assert.equal(Object.keys((await store.read()).calls).length, MAX_KEYS_PER_FILE + 2);
    rmSync(file);
    rmSync(path.join(projects, 'many.jsonl'));
    assert.deepEqual(await store.read(), { calls: {}, files: 0 });
    assert.equal((await nodeFs.readText(cache)).includes('big.jsonl'), false);
    const state = (mtimeMs: number) => ({ size: 1, mtimeMs, offset: 1, counts: {} });
    assert.deepEqual(Object.keys(newest({ a: state(1), b: state(3), c: state(2) }, 2)), ['b', 'c']);
  });
});
