// Отправка зеркала частями (FR-17017) на подставном хосте: размеры вызовов, срок каждого вызова ssh, порядок кусков, сверка sha256, отказ - заметка.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type { Host } from '../host.ts';
import { mirrorHash, toBase64, type ClaudeMirror } from '../mirror.ts';
import { CONFIG_CALL_BYTES, CONFIG_CALL_MS, CONFIG_PIECE_BYTES, RemoteService } from '../service.ts';

const SID = '11111111-1111-1111-1111-111111111111';

async function mirrorOf(sizes: Record<string, number>): Promise<ClaudeMirror> {
  const files = Object.entries(sizes).map(([rel, size]) => ({ rel, mode: 0o644, b64: toBase64(new Uint8Array(size).fill(rel.length)) }));
  return { hash: await mirrorHash(files, [], []), files, marketplaces: [], plugins: [], env: {}, mcp: {}, skipped: [] };
}

interface Call {
  messages: Record<string, unknown>[];
  timeoutMs: number | undefined;
}

function stub(config: string | null, fail = false) {
  const rpc: Call[] = [];
  const requests: { msg: Record<string, unknown>; timeoutMs: number | undefined }[] = [];
  const host = {
    host: 'dev1',
    tools: { gh: false, glab: false },
    claudeLoggedIn: true,
    features: ['vars'],
    config,
    disk: null,
    use: <T>(work: () => Promise<T>): Promise<T> => work(),
    closeIfIdle: () => undefined,
    ensure: () => Promise.resolve(),
    rpc: async (messages: Record<string, unknown>[], timeoutMs?: number) => {
      rpc.push({ messages, timeoutMs });
      if (fail) throw new Error('обрыв ssh');
      return messages.map(() => ({}));
    },
    request: async (msg: Record<string, unknown>, timeoutMs?: number) => {
      requests.push({ msg, timeoutMs });
      return msg.type === 'spawn' ? { cwd: '/h/work/a', clones: ['/h/work/a'] } : {};
    },
  } as unknown as Host & { config: string | null };
  return { host, rpc, requests };
}

function service(host: Host, mirror: ClaudeMirror | (() => ClaudeMirror), consent: { enabled: boolean; mcp: string[]; env: string[] } = { enabled: true, mcp: [], env: [] }, asked: string[][] = []): RemoteService {
  return new RemoteService({
    host: () => host,
    project: async () => ({ repos: ['/r/a'], hosts: ['dev1'] }),
    originUrl: async () => 'git@h:o/a.git',
    gitAuth: async (urls) => (asked.push(urls), []),
    claudeToken: async () => null,
    uuid: () => SID,
    secret: () => 's'.repeat(43),
    hostOf: () => undefined,
    remember: () => undefined,
    aliases: () => ['dev1'],
    mirror: async () => ({ mirror: typeof mirror === 'function' ? mirror() : mirror, consent }),
  });
}

describe('зеркало настройки Claude: отправка частями', () => {
  it('каждый вызов ssh до 30 с и до мегабайта, куски файла по порядку без пропусков, config называет размер и sha256; запуск идёт после них', async () => {
    const mirror = await mirrorOf({ 'skills/a/big.md': 2_500_000, 'CLAUDE.md': 10, 'hooks/empty.sh': 0 });
    const { host, rpc, requests } = stub(null);
    await service(host, mirror).create('p1', { host: 'dev1', repo: '/r/a', branch: 'b' });
    assert.ok(rpc.length >= 3, `вызовов ${String(rpc.length)}`);
    for (const call of rpc) {
      assert.equal(call.timeoutMs, CONFIG_CALL_MS);
      assert.ok(CONFIG_CALL_MS <= 30_000);
      const raw = call.messages.reduce((sum, m) => sum + Buffer.from(String(m.b64), 'base64').length, 0);
      assert.ok(raw <= CONFIG_CALL_BYTES, `вызов ${String(raw)} байт`);
      for (const m of call.messages) assert.ok(Buffer.from(String(m.b64), 'base64').length <= CONFIG_PIECE_BYTES);
    }
    const parts = rpc.flatMap((c) => c.messages);
    const joined = new Map<string, Buffer[]>();
    for (const m of parts) {
      const list = joined.get(String(m.rel)) ?? [];
      assert.equal(m.offset, list.reduce((n, b) => n + b.length, 0), 'куски идут подряд');
      assert.equal(m.hash, mirror.hash);
      joined.set(String(m.rel), [...list, Buffer.from(String(m.b64), 'base64')]);
    }
    const config = requests.find((r) => r.msg.type === 'config');
    assert.ok(config);
    assert.equal(config.timeoutMs, CONFIG_CALL_MS);
    const staged = config.msg.staged as { rel: string; size: number; sha256: string }[];
    assert.deepEqual(staged.map((s) => s.rel), mirror.files.map((f) => f.rel));
    for (const s of staged) assert.equal(createHash('sha256').update(Buffer.concat(joined.get(s.rel) ?? [])).digest('hex'), s.sha256, s.rel);
    assert.equal(staged.find((s) => s.rel === 'skills/a/big.md')?.size, 2_500_000);
    assert.deepEqual(config.msg.files, []);
    assert.ok(requests.findIndex((r) => r.msg.type === 'config') < requests.findIndex((r) => r.msg.type === 'spawn'), 'настройка раньше запуска');
    assert.equal(host.config, mirror.hash);
  });

  it('хэш на хосте тот же - ничего не шлётся; выключено и на хосте пусто - ничего; обрыв на куске - заметка, сессия создаётся', async () => {
    const mirror = await mirrorOf({ 'CLAUDE.md': 10 });
    const same = stub(mirror.hash);
    await service(same.host, mirror).create('p1', { host: 'dev1', repo: '/r/a', branch: 'b' });
    assert.equal(same.rpc.length + same.requests.filter((r) => r.msg.type === 'config').length, 0);
    const off = stub(null);
    await service(off.host, mirror, { enabled: false, mcp: [], env: [] }).create('p1', { host: 'dev1', repo: '/r/a', branch: 'b' });
    assert.equal(off.rpc.length + off.requests.filter((r) => r.msg.type === 'config').length, 0);
    const broken = stub(null, true);
    const info = await service(broken.host, mirror).create('p1', { host: 'dev1', repo: '/r/a', branch: 'b' });
    assert.ok(info.notes?.some((n) => n.includes('настройка Claude на хост не передана: обрыв ssh')));
    assert.equal(broken.requests.some((r) => r.msg.type === 'config'), false, 'без частей config не шлётся');
    assert.equal(broken.host.config, null);
    assert.ok(broken.requests.some((r) => r.msg.type === 'spawn'));
  });

  it('уходит на хост при смене хэша и один раз; маркетплейсы получают свой git-доступ; spawn несёт env, MCP и память', async () => {
    // Память проекта на хост не отправляется (FR-17017, allowlist манифеста): в spawn только env и MCP.
    const market = async (hash: string): Promise<ClaudeMirror> => ({ ...(await mirrorOf({ 'CLAUDE.md': 1 })), hash, marketplaces: [{ name: 'm', source: 'org/m' }], env: { FOO: 'bar' }, mcp: { web: { type: 'http', url: 'https://x' } }, skipped: ['плагин x не уходит: локальный маркетплейс'] });
    const first = await market('a'.repeat(64));
    let current = first;
    const asked: string[][] = [];
    const { host, requests } = stub(null);
    const svc = service(host, () => current, { enabled: true, mcp: ['web'], env: ['FOO'] }, asked);
    const create = (branch: string) => svc.create('p1', { host: 'dev1', repo: '/r/a', branch });
    const configs = () => requests.filter((r) => r.msg.type === 'config').map((r) => r.msg);
    const info = await create('feat/x');
    assert.deepEqual(configs().map((m) => m.hash), ['a'.repeat(64)]);
    assert.deepEqual(asked[0], ['https://github.com/org/m.git'], 'доступ маркетплейсам собирается отдельно от доступа сессии');
    assert.deepEqual(configs()[0]?.auth, { git: [] });
    const spawn = requests.find((r) => r.msg.type === 'spawn')?.msg;
    assert.deepEqual([spawn?.env, Object.keys(spawn?.mcp as object), spawn?.memory], [{ FOO: 'bar' }, ['web'], []], 'память не отправляется');
    assert.ok(info.notes?.includes(current.skipped[0] as string));
    await create('feat/y');
    assert.equal(configs().length, 1, 'тот же хэш не шлётся повторно');
    current = await market('b'.repeat(64));
    await create('feat/z');
    assert.equal(configs().length, 2);
  });

  it('отказ хоста принять зеркало не мешает запуску: заметка называет причину', async () => {
    const mirror = { ...(await mirrorOf({})), hash: 'нехэш' };
    const { host, requests } = stub(null);
    const request = host.request.bind(host);
    host.request = async (msg, timeoutMs) => {
      if (msg.type === 'config') throw new Error('некорректная настройка Claude');
      return request(msg, timeoutMs);
    };
    const info = await service(host, mirror).create('p1', { host: 'dev1', repo: '/r/a', branch: 'b' });
    assert.deepEqual(info.notes, ['для h нет токена gh или glab на этой машине: клон и push идут ключами хоста', 'настройка Claude на хост не передана: некорректная настройка Claude']);
    assert.ok(requests.some((r) => r.msg.type === 'spawn'));
  });

  it('env и серверы MCP идут в spawn только отмеченные', async () => {
    const mirror = { ...(await mirrorOf({ 'CLAUDE.md': 1 })), env: { A: '1', B: '2' }, mcp: { web: { type: 'http', url: 'https://x' }, tool: { command: 'sh' } } };
    const { host, requests } = stub(null);
    await service(host, mirror, { enabled: true, mcp: ['web'], env: ['B'] }).create('p1', { host: 'dev1', repo: '/r/a', branch: 'b' });
    const spawn = requests.find((r) => r.msg.type === 'spawn')?.msg;
    assert.deepEqual(spawn?.env, { B: '2' });
    assert.deepEqual(Object.keys(spawn?.mcp as object), ['web']);
  });
});
