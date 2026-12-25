// Канал к демону на хосте (FR-17005, NFR-17002): порт тестов HostLink из test/remote-link.test.ts ai-cyborg (якорь матрицы паритета). Утверждения те же, меняется доступ:
// вместо RemoteSessions и подставного транспорта - `Host` плагина и подставной канал `ssh` (`link-kit.ts`), пауза переподключения выстреливается вручную.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Links } from '../agent.ts';
import { Host, RECONNECT_MS, type HostDeps } from '../host.ts';
import { CLOSE_WAIT_MS, RemoteService, type ServiceDeps } from '../service.ts';
import type { Ssh } from '../ssh.ts';
import { bundle, until } from './kit.ts';
import { fakeSsh, fakeTimers } from './link-kit.ts';

async function world(options: Parameters<typeof fakeSsh>[1] = {}, deps: Partial<HostDeps> = {}) {
  const b = await bundle();
  const fake = fakeSsh(b.version, options);
  const clock = fakeTimers();
  const states: { online: boolean; reason?: string }[] = [];
  let reconnects = 0;
  const host = new Host({
    host: 'dev1',
    ssh: fake.ssh as unknown as Ssh,
    bundle: b,
    instance: 'inst-1',
    timers: clock.timers,
    sleep: () => Promise.resolve(),
    wanted: () => true,
    onState: (s) => void states.push(s),
    onReconnect: () => void reconnects++,
    ...deps,
  });
  return { b, fake, clock, host, states, reconnects: () => reconnects };
}

describe('Host: проверка хоста и установка демона (порт HostLink: проверка хоста и установка демона)', () => {
  it('проверка называет нехватку, канал не открывается молча', async () => {
    const w = await world();
    w.fake.ssh.run = async () => ({ code: 0, stdout: 'home=/h\nuname=Linux\nnode=\ngit=/g\nclaude=\nscript=/s\nauth=\n', stderr: '' });
    await assert.rejects(w.host.ensure(), /на хосте нет: node ≥ 18, claude/);
    assert.equal(w.fake.opens.length, 0);
  });

  it('отказ ssh называется причиной: пароль, host key', async () => {
    const w = await world();
    w.fake.fail({ code: 255, stderr: 'dev1: Permission denied (publickey,password).' });
    await assert.rejects(w.host.ensure(), /ssh-agent/);
  });

  it('демон ставится, когда версии нет на хосте, и не ставится повторно; канал - connect.sh каталога версии', async () => {
    const w = await world();
    w.fake.install([]);
    await w.host.ensure();
    assert.equal(w.fake.runs.filter((s) => s.startsWith('set -e')).length, 1);
    assert.match(w.fake.opens[0]?.cmd ?? '', new RegExp(`^sh \\.cyborg/agentd/${w.b.version}/connect\\.sh$`));
    const again = await world();
    await again.host.ensure();
    assert.equal(again.fake.runs.filter((s) => s.startsWith('set -e')).length, 0);
  });

  it('старая версия демона без сессий - shutdown и новый демон', async () => {
    const w = await world({ hello: (call) => (call === 1 ? { version: 'old-version' } : {}) });
    await w.host.ensure();
    assert.ok(w.fake.channels[0]?.seen.some((m) => m.type === 'shutdown'));
    assert.equal(w.fake.opens.length, 2);
    assert.equal(w.host.state, 'online');
  });

  it('shutdown старого демона доходит до него раньше, чем закрывается канал', async () => {
    const order: string[] = [];
    const w = await world({ order, writeDelayMs: 5, hello: (call) => (call === 1 ? { version: 'old-version' } : {}) });
    await w.host.ensure();
    assert.deepEqual(order.filter((e) => e === 'write:shutdown' || e === 'close').slice(0, 2), ['write:shutdown', 'close']);
  });

  it('старая версия с сессиями и совместимым proto - работа со старым демоном без shutdown', async () => {
    const w = await world({ hello: () => ({ version: 'old-version', sessions: 1 }) });
    await w.host.ensure();
    assert.equal(w.fake.channels[0]?.seen.some((m) => m.type === 'shutdown'), false);
    assert.equal(w.host.state, 'online');
  });

  it('несовместимый демон с сессиями - отказ с числом сессий, канал закрыт', async () => {
    const w = await world({ hello: () => ({ proto: 99, version: 'zzz', sessions: 2 }) });
    await assert.rejects(w.host.ensure(), /несовместимой версии с 2 сессиями/);
    assert.equal(w.fake.channels[0]?.closed, true);
  });

  it('демон не обновился за 4 попытки - отказ; hello несёт экземпляр Cyborg; место на диске и хэш зеркала берутся из ответа', async () => {
    const stuck = await world({ hello: () => ({ version: 'старая' }) });
    await assert.rejects(stuck.host.ensure(), /демон на хосте не обновился/);
    assert.equal(stuck.fake.channels.flatMap((c) => c.seen).filter((m) => m.type === 'shutdown').length, 4);
    const ok = await world({ hello: () => ({ disk: { free: 4, total: 8 }, config: 'h1' }) });
    await ok.host.ensure();
    assert.deepEqual(ok.host.disk, { free: 4, total: 8 });
    assert.equal(ok.host.config, 'h1');
    assert.equal(ok.host.home, '/home/u');
    assert.equal(ok.fake.channels[0]?.seen[0]?.instance, 'inst-1');
  });
});

describe('Host: обрыв связи, переподключение, ввод без связи (FR-17005)', () => {
  it('пачка по одному каналу: ответы по порядку сообщений; ответ error - отказ с текстом демона', async () => {
    const w = await world({ reply: (m) => (m.type === 'list' ? { type: 'list', sessions: [] } : m.type === 'attach' ? { type: 'error', message: 'сессия на хосте не найдена' } : undefined) });
    const [list] = await w.host.rpc([{ type: 'list' }]);
    assert.deepEqual(list?.sessions, []);
    assert.equal(w.fake.opens.length, 1);
    await assert.rejects(w.host.request({ type: 'attach', sid: 'x' }), /сессия на хосте не найдена/);
  });

  it('нет ответа на запрос: «не ответил за N с» по сроку; обрыв канала - причина ssh, ожидающие запросы отклонены', async () => {
    const w = await world();
    await w.host.ensure();
    const silent = w.host.request({ type: 'list' }, 5000);
    w.clock.fire(5000);
    await assert.rejects(silent, /не ответил за 5 с/);
    const waiting = w.host.request({ type: 'list' });
    w.fake.channels[0]?.cut();
    await assert.rejects(waiting, /хост не ответил за 15 с/);
  });

  it('обрыв: состояние offline с причиной, повторы с растущей паузой до 60 с, после подключения online и onReconnect один раз', async () => {
    const w = await world();
    await w.host.ensure();
    assert.equal(w.host.state, 'online');
    assert.equal(w.reconnects(), 0, 'первое подключение - не переподключение');
    w.fake.channels[0]?.cut();
    assert.equal(w.host.state, 'offline');
    assert.deepEqual(w.states.at(-1), { online: false, reason: 'хост не ответил за 15 с' });
    // Хост лежит: каждый повтор падает, пауза растёт 1, 2, 4 ... 60 с и дальше не больше минуты.
    w.fake.fail({ code: 255, stderr: 'ssh: connect to host dev1: Connection timed out' });
    const delays: number[] = [];
    for (let i = 0; i < RECONNECT_MS.length + 2; i++) {
      const next = w.clock.queue.filter((t) => t.alive && RECONNECT_MS.includes(t.ms)).at(-1);
      assert.ok(next, `повтор ${String(i)} назначен`);
      delays.push(next.ms);
      w.clock.fire(next.ms);
      await until('повтор выполнен', () => w.clock.queue.filter((t) => t.alive && RECONNECT_MS.includes(t.ms)).length === 1 && w.host.state === 'offline');
    }
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    w.fake.fail(null);
    w.clock.fire(60000);
    await until('канал вернулся', () => w.host.state === 'online');
    assert.equal(w.reconnects(), 1);
    assert.deepEqual(w.states.at(-1), { online: true });
    assert.equal(w.fake.channels.at(-1)?.seen[0]?.instance, 'inst-1', 'тот же экземпляр забирает свои сессии у демона');
  });

  it('неудачное подключение по запросу окна во время обрыва не снимает повтор: хост вернулся - канал снова на связи', async () => {
    const w = await world();
    await w.host.ensure();
    w.fake.channels[0]?.cut();
    w.fake.fail({ code: 255, stderr: 'dev1: Permission denied' });
    await assert.rejects(w.host.ensure(), /ssh-agent/);
    assert.equal(w.clock.queue.filter((t) => t.alive && RECONNECT_MS.includes(t.ms)).length, 1, 'повтор остался назначен');
    w.fake.fail(null);
    const timer = w.clock.queue.filter((t) => t.alive && RECONNECT_MS.includes(t.ms)).at(-1);
    w.clock.fire(timer?.ms ?? 0);
    await until('канал вернулся', () => w.host.state === 'online');
  });

  it('ввод без связи: send отбрасывает, request отказывает «нет связи», сообщение не теряется молча; после возврата канала запрос идёт', async () => {
    const w = await world({ reply: (m) => (m.type === 'report' ? { type: 'report' } : undefined) });
    await w.host.ensure();
    w.fake.channels[0]?.cut();
    assert.equal(w.host.send({ type: 'input', sid: 's', data: 'x' }), false);
    await assert.rejects(w.host.request({ type: 'report', sid: 's' }), /нет связи с dev1/);
    await w.host.ensure();
    assert.equal((await w.host.request({ type: 'report', sid: 's' })).type, 'report');
    assert.equal(w.host.send({ type: 'input', sid: 's', data: 'y' }), true);
    assert.deepEqual(w.fake.channels.at(-1)?.seen.at(-1), { type: 'input', sid: 's', data: 'y' });
  });

  it('выгрузка плагина закрывает канал без повторов: демон и сессии на хосте живут дальше; повтор, назначенный до закрытия, снят', async () => {
    const w = await world();
    await w.host.ensure();
    w.fake.channels[0]?.cut();
    assert.ok(w.clock.queue.some((t) => t.alive));
    w.host.close();
    assert.equal(w.clock.queue.filter((t) => t.alive).length, 0);
    assert.equal(w.host.state, 'offline');
    const w2 = await world();
    await w2.host.ensure();
    w2.host.close();
    assert.equal(w2.fake.channels[0]?.closed, true);
    assert.equal(w2.fake.channels[0]?.seen.some((m) => m.type === 'shutdown'), false, 'демон не останавливается');
    assert.equal(w2.clock.queue.filter((t) => t.alive).length, 0);
  });

  it('без вкладок на хосте (wanted - false) канал после обрыва не поднимают: демону ничто не мешает выйти по простою', async () => {
    const w = await world({}, { wanted: () => false });
    await w.host.ensure();
    w.fake.channels[0]?.cut();
    assert.equal(w.clock.queue.filter((t) => t.alive).length, 0);
  });
});

describe('Links: канал хоста и вкладки (link: offline)', () => {
  it('оборванный канал помечает все вкладки хоста, возвращённый снимает; закрытая вкладка выпадает', () => {
    const links = new Links();
    links.track('s1', 'dev1');
    links.track('s2', 'dev1');
    links.track('s3', 'dev2');
    assert.equal(links.wanted('dev1'), true);
    assert.equal(links.wanted('dev9'), false);
    links.channel('dev1', false);
    assert.deepEqual(links.list().sort(), ['s1', 's2']);
    links.forget('s1');
    assert.deepEqual(links.list(), ['s2']);
    links.channel('dev1', true);
    assert.deepEqual(links.list(), []);
    links.seen('s3', false);
    assert.deepEqual(links.list(), ['s3'], 'опрос событий тоже ставит отметку');
  });
});

describe('канал без вкладок и сессий закрывается после разовой операции', () => {
  const scope = { repos: ['/r/a'], hosts: ['dev1'] };
  const empty = async (wanted = false) => {
    const w = await world({ reply: (m) => (m.type === 'list' ? { type: 'list', sessions: [] } : m.type === 'purge' ? { type: 'purge', results: [] } : undefined) }, { wanted: () => wanted });
    const service = new RemoteService({ host: () => w.host, aliases: () => ['dev1'], project: async () => scope, originUrl: async () => null, hostOf: () => undefined, remember: () => undefined } as unknown as ServiceDeps);
    return { w, service };
  };

  it('discover без своих сессий на хосте закрывает канал: демону ничто не мешает выйти по простою', async () => {
    const { w, service } = await empty();
    assert.deepEqual((await service.discover('p1')).sessions, []);
    assert.equal(w.host.state, 'offline');
    assert.equal(w.fake.channels[0]?.closed, true);
  });

  it('discover, подхвативший сессию, канал оставляет: он понадобится её вкладке', async () => {
    const w = await world({ reply: (m) => (m.type === 'list' ? { type: 'list', sessions: [{ sid: '11111111-1111-1111-1111-111111111111', dirs: ['/r/a'], cwd: '/h/a' }] } : undefined) }, { wanted: () => false });
    const service = new RemoteService({ host: () => w.host, project: async () => scope, remember: () => undefined } as unknown as ServiceDeps);
    assert.equal((await service.discover('p1')).sessions.length, 1);
    assert.equal(w.host.state, 'online');
    w.host.close();
  });

  it('«История» и уборка тоже не держат канал; канал с вкладками на хосте остаётся', async () => {
    const { w, service } = await empty();
    await service.historyOf(scope);
    assert.equal(w.host.state, 'offline', 'history');
    await service.purge('p1', 'dev1', [], false);
    assert.equal(w.host.state, 'offline', 'purge');
    const held = await empty(true);
    await held.service.discover('p1');
    await held.service.historyOf(scope);
    assert.equal(held.w.host.state, 'online');
    held.w.host.close();
  });

  it('канал не закрывается под идущей операцией: просьба закрыть ждёт её конца', async () => {
    const { w } = await empty();
    await w.host.use(async () => {
      await w.host.ensure();
      w.host.closeIfIdle();
      assert.equal(w.host.state, 'online', 'между запросами операции канал держится');
      await w.host.request({ type: 'list' });
    });
    assert.equal(w.host.state, 'offline');
  });
});

describe('«История» и связь с хостом', () => {
  it('«История»: живой канал, не ответивший на list, вкладки хоста «нет связи» не помечает', async () => {
    const links = new Links();
    const w = await world({}, { onState: (s) => links.channel('dev1', s.online) });
    await w.host.ensure();
    links.track('11111111-1111-1111-1111-111111111111', 'dev1');
    const service = new RemoteService({ host: () => w.host } as unknown as ServiceDeps);
    const got = service.historyOf({ repos: ['/r/a'], hosts: ['dev1'] });
    await until('запрос list ждёт ответа', () => w.clock.queue.some((t) => t.alive && t.ms === 15_000));
    w.clock.fire(15_000);
    assert.deepEqual((await got).unreachable.map((u) => u.host), ['dev1']);
    assert.deepEqual(links.list(), []);
  });
});

describe('close не теряется из-за отложенного закрытия канала', () => {
  const A = 'aaaaaaaa-1111-1111-1111-111111111111';
  const B = 'bbbbbbbb-2222-2222-2222-222222222222';
  const scope = { repos: ['/r/a'], hosts: ['dev1'] };
  /** Демон, у которого уборка A идёт, пока тест не ответит за него; остальное отвечает сразу. */
  async function closing(deps: Partial<HostDeps> = {}) {
    const slow: Record<string, unknown>[] = [];
    const w = await world(
      {
        reply: (m) => {
          if (m.type === 'close' && m.sid === A) return void slow.push(m);
          if (m.type === 'close') return { type: 'closed', removed: [], kept: [] };
          if (m.type === 'list') return { type: 'list', sessions: [] };
          if (m.type === 'attach') return { type: 'attached' };
          return undefined;
        },
      },
      { wanted: () => false, ...deps },
    );
    const service = new RemoteService({ host: () => w.host, hostOf: () => 'dev1', aliases: () => ['dev1'], project: async () => scope, remember: () => undefined, timers: w.clock.timers } as unknown as ServiceDeps);
    const closes = () => w.fake.channels.flatMap((c) => c.seen).filter((m) => m.type === 'close').map((m) => m.sid);
    const answer = () => w.fake.channels[0]?.push({ type: 'closed', rid: slow[0]?.rid, removed: [], kept: [] });
    return { w, service, closes, answer };
  }

  it('«История» во время долгой уборки: следующий close доходит до демона; без вкладок канал после уборок закрывается', async () => {
    const { w, service, closes, answer } = await closing();
    const first = service.close(A, false);
    await until('уборка A идёт', () => closes().length === 1);
    await service.historyOf(scope);
    assert.equal(w.host.state, 'online', 'идущая уборка держит канал');
    answer();
    await first;
    assert.equal(w.host.state, 'offline', 'после уборки канал без вкладок не нужен');
    await service.close(B, false);
    assert.deepEqual(closes(), [A, B]);
    assert.equal(w.host.state, 'offline');
  });

  it('просьба закрыть канал, отложенная из-за чужого запроса, не срабатывает между проверкой связи и close', async () => {
    const { w, service, closes } = await closing();
    await w.host.ensure();
    const other = w.host.request({ type: 'list' });
    w.host.closeIfIdle();
    await other;
    assert.equal(w.host.state, 'online');
    await service.close(B, false);
    assert.deepEqual(closes(), [B]);
  });

  it('поздний ответ уборки: канал держится до него, затем закрывается', async () => {
    const { w, service, closes, answer } = await closing();
    const first = service.close(A, false);
    const refused = assert.rejects(first, /не ответил за/);
    await until('уборка A идёт', () => closes().length === 1);
    w.clock.fire(CLOSE_WAIT_MS);
    await refused;
    w.host.closeIfIdle();
    assert.equal(w.host.state, 'online', 'ответ демона ещё не пришёл');
    answer();
    await until('канал закрыт', () => w.host.state === 'offline');
    assert.ok(w.fake.channels[0]?.seen.some((m) => m.type === 'attach' && m.sid === A), 'запись сессии снята до закрытия канала');
  });
});
