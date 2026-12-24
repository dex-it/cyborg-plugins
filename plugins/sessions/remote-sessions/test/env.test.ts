// Управляемое окружение на хостах (FR-21007, FR-21008): переносит блок «удалённые сессии и окружение Cyborg» test/remote-link.test.ts ai-cyborg (c780618) -
// правило токена входа, переменные в `spawn` и `wake`, демон прежней версии. Окружение процесса на хосте и хранение только в памяти демона проверяют
// companions/agentd/test/agentd.test.ts.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { EnvSnapshot } from '@cyborg-plugins/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import type { ProjectView } from '../args.ts';
import { hostEnv, CLAUDE_TOKEN_ENV as TOKEN } from '../env.ts';
import type { Host, Msg } from '../host.ts';
import { RemoteService, type ServiceDeps } from '../service.ts';
import { rig } from './kit.ts';

const SID = '11111111-1111-1111-1111-111111111111';
const project: ProjectView = { repos: ['/r/a'], hosts: ['dev1'] };
const snap = (set: Record<string, string> = {}, unset: string[] = [], starting = false): EnvSnapshot => ({ set, unset, starting });
const environment = (snapshot: EnvSnapshot, inherited?: string) => hostEnv({ contract: () => ({ snapshot: async () => snapshot }), inherited: async () => inherited });

interface Run {
  sent: Record<string, unknown>[];
  create(): Promise<{ notes?: string[] }>;
  wake(): Promise<{ notes?: string[] }>;
  spawn(): { auth: { claude?: string }; vars: { set: Record<string, string>; unset: string[] } };
}

function run(extra: Partial<ServiceDeps>, host: { loggedIn?: boolean; features?: string[] } = {}): Run {
  const sent: Record<string, unknown>[] = [];
  const stub = {
    host: 'dev1',
    tools: { gh: false, glab: false },
    config: null,
    claudeLoggedIn: host.loggedIn ?? false,
    features: host.features ?? ['vars', 'sleep'],
    use: <T>(work: () => Promise<T>): Promise<T> => work(),
    closeIfIdle: () => undefined,
    ensure: () => Promise.resolve(),
    request: async (msg: Record<string, unknown>): Promise<Msg> => {
      sent.push(msg);
      return { type: String(msg.type), cwd: '/h/a', clones: ['/h/a'] };
    },
  } as unknown as Host;
  const service = new RemoteService({
    host: () => stub,
    hostOf: () => 'dev1',
    remember: () => undefined,
    aliases: () => ['dev1'],
    project: async () => project,
    originUrl: async () => 'git@gl.example.com:o/a.git',
    gitAuth: async () => [],
    claudeToken: async () => null,
    uuid: () => SID,
    secret: () => 's'.repeat(43),
    ...extra,
  });
  return {
    sent,
    create: () => service.create('p1', { host: 'dev1', repo: '/r/a', branch: 'feat' }),
    wake: () => service.wakeSession(stub, SID, ['/r/a'], '/h/a'),
    spawn: () => sent.find((m) => m.type === 'spawn') as unknown as ReturnType<Run['spawn']>,
  };
}

const noToken = (msg: ReturnType<Run['spawn']>): boolean => !(TOKEN in msg.vars.set) && !msg.vars.unset.includes(TOKEN);

describe('удалённые сессии и окружение: токен входа Claude', () => {
  it('сохранённый во «Входе Claude» сильнее выбранного в «Окружении»; переменная на хост не уходит отдельно', async () => {
    const r = run({ env: environment(snap({ [TOKEN]: 'sk-ant-oat01-SELECTED' })), claudeToken: async () => 'sk-ant-oat01-SAVED' });
    await r.create();
    assert.equal(r.spawn().auth.claude, 'sk-ant-oat01-SAVED');
    assert.ok(noToken(r.spawn()));
  });

  it('без сохранённого - выбранный в «Окружении»', async () => {
    const r = run({ env: environment(snap({ [TOKEN]: 'sk-ant-oat01-SELECTED' }), 'sk-ant-oat01-INHERITED') });
    await r.create();
    assert.equal(r.spawn().auth.claude, 'sk-ant-oat01-SELECTED');
    assert.ok(noToken(r.spawn()));
  });

  it('без сохранённого и выбора - унаследованный приложением', async () => {
    const r = run({ env: environment(snap(), 'sk-ant-oat01-INHERITED') });
    await r.create();
    assert.equal(r.spawn().auth.claude, 'sk-ant-oat01-INHERITED');
  });

  it('снятый не мешает сохранённому', async () => {
    const r = run({ env: environment(snap({}, [TOKEN])), claudeToken: async () => 'sk-ant-oat01-SAVED' });
    await r.create();
    assert.equal(r.spawn().auth.claude, 'sk-ant-oat01-SAVED');
    assert.ok(noToken(r.spawn()));
  });

  it('снятый без сохранённого прячет и унаследованный: хост без входа отвергается с отсылкой ко «Входу Claude», spawn не уходит', async () => {
    const r = run({ env: environment(snap({}, [TOKEN]), 'sk-ant-oat01-INHERITED') });
    await assert.rejects(r.create(), /не залогинен: .*вкладка «Вход Claude»/);
    await assert.rejects(r.wake(), /не залогинен: .*вкладка «Вход Claude»/);
    assert.deepEqual(r.sent.filter((m) => m.type === 'spawn' || m.type === 'wake'), []);
  });

  it('без токена на хосте, где claude залогинен сам: сессия создаётся без токена', async () => {
    const r = run({ env: environment(snap({}, [TOKEN])) }, { loggedIn: true });
    await r.create();
    assert.equal(r.spawn().auth.claude, undefined);
    assert.ok(noToken(r.spawn()));
  });
});

describe('удалённые сессии и окружение: переменные', () => {
  it('spawn и wake несут выбранное и снятое', async () => {
    const r = run({ env: environment(snap({ ENVT_A: 'a' }, ['ENVT_B'])) }, { loggedIn: true });
    assert.deepEqual((await r.create()).notes?.filter((n) => n.includes('переменные')), []);
    await r.wake();
    const vars = { set: { ENVT_A: 'a' }, unset: ['ENVT_B'] };
    assert.deepEqual(r.spawn().vars, vars);
    assert.deepEqual(r.sent.find((m) => m.type === 'wake')?.vars, vars);
  });

  it('демон прежней версии (без vars): сессия идёт с пометкой во вкладке; без переменных пометки нет', async () => {
    const old = run({ env: environment(snap({ ENVT_A: 'a' })) }, { loggedIn: true, features: [] });
    assert.match((await old.create()).notes?.join(' ') ?? '', /демон на хосте старой версии не принял переменные окружения/);
    assert.match((await old.wake()).notes?.join(' ') ?? '', /не принял переменные/);
    const empty = run({ env: environment(snap()) }, { loggedIn: true, features: [] });
    assert.doesNotMatch((await empty.create()).notes?.join(' ') ?? '', /переменные/);
  });

  it('без плагина «Окружение» переменных нет, токен - унаследованный', async () => {
    const env = hostEnv({ contract: () => undefined, inherited: async () => 'sk-ant-oat01-INHERITED' });
    assert.deepEqual(await env.vars(), { set: {}, unset: [] });
    assert.equal(await env.token(), 'sk-ant-oat01-INHERITED');
  });

  it('пока идёт вычисление выражений при старте, переменные ждутся', async () => {
    let calls = 0;
    const env = hostEnv({ contract: () => ({ snapshot: async () => (++calls < 3 ? snap({}, [], true) : snap({ ENVT_A: 'a' })) }), inherited: async () => undefined, sleep: async () => undefined });
    assert.deepEqual(await env.vars(), { set: { ENVT_A: 'a' }, unset: [] });
    assert.equal(calls, 3);
  });
});

/** Все обычные файлы каталога одной строкой. */
const everything = (dir: string): string =>
  readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, String(name)))
    .filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile())
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');

describe('переменные на настоящем демоне', () => {
  it('значения не попадают на диск хоста, в аргументы ssh, state, config и журнал плагина', async () => {
    const secret = 'ZNACHENIE-IZ-OKRUZHENIYA';
    const provider: InlinePlugin = {
      manifest: { id: 'fake-env', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.env': '1.0' } },
      module: {
        activate(ctx) {
          ctx.contracts.provide('cyborg.env', '1.0', { snapshot: async () => snap({ ENVT_SECRET: secret }), stamp: async () => ({ digests: {}, remote: true }), stale: async () => [], onChange: () => ({ dispose() {} }) });
        },
      },
    };
    await using r = await rig({ repos: true, extraPlugins: [provider] });
    assert.ok(r.repos);
    const info = (await r.call('remote-sessions.create', 'p1', { host: 'dev1', repo: r.repos.work.dir, branch: 'env' })) as { resumeId: string; notes?: string[] };
    assert.doesNotMatch(info.notes?.join(' ') ?? '', /переменные/, 'демон этой сборки принимает vars');
    for (const [what, text] of [
      ['диск хоста', everything(r.sshHome)],
      ['аргументы ssh', r.sshLog().join('\n')],
      ['state', JSON.stringify([...r.state.docs])],
      ['config', JSON.stringify([...r.config.docs])],
      ['журнал', JSON.stringify(r.kernel.journal) + r.logs.join('\n')],
    ] as const)
      assert.equal(text.includes(secret), false, what);
    await r.call('remote-sessions.close', info.resumeId, true);
  });
});

describe('перезапуск с новым окружением: сон по запросу (FR-21016)', () => {
  const sleeping = (item: Record<string, unknown> | undefined, features = ['vars', 'sleep']) => {
    const sent: Record<string, unknown>[] = [];
    const stub = {
      host: 'dev1',
      features,
      use: <T>(work: () => Promise<T>): Promise<T> => work(),
      closeIfIdle: () => undefined,
      ensure: () => Promise.resolve(),
      request: async (msg: Record<string, unknown>): Promise<Msg> => {
        sent.push(msg);
        return { type: String(msg.type), sessions: item ? [item] : [] };
      },
    } as unknown as Host;
    const service = new RemoteService({ host: () => stub, hostOf: () => 'dev1', aliases: () => ['dev1'], remember: () => undefined } as unknown as ServiceDeps);
    return { sent, sleep: () => service.sleep(SID), types: () => sent.map((m) => m.type) };
  };

  it('сессия человека усыпляется: демону уходит sleep с её идентификатором', async () => {
    const r = sleeping({ sid: SID, origin: 'human' });
    await r.sleep();
    assert.deepEqual(r.sent.at(-1), { type: 'sleep', sid: SID });
  });

  it('демон без sleep - отказ с причиной, сессия работает', async () => {
    const r = sleeping({ sid: SID, origin: 'human' }, ['vars']);
    await assert.rejects(r.sleep(), /демон на хосте старой версии не усыпляет/);
    assert.deepEqual(r.types(), ['list']);
  });

  it('открытая другой сессией и пропавшая не усыпляются', async () => {
    const tool = sleeping({ sid: SID, origin: 'tool' });
    await assert.rejects(tool.sleep(), /ведёт вызвавшая/);
    assert.deepEqual(tool.types(), ['list']);
    await assert.rejects(sleeping(undefined).sleep(), /не найдена на dev1/);
  });
});
