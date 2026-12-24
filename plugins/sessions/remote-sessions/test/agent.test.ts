// События и «История» удалённого агента на подставных ssh и службе: что `watch` читает на хосте, как переводит и что делает при подхвате.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentEvent } from '@cyborg-harness/contracts';
import { makeAgent, type AgentDeps } from '../agent.ts';
import { translate, waitingReason, wholeLines } from '../events.ts';
import { Host } from '../host.ts';
import type { RemoteService } from '../service.ts';
import type { Ssh, SshResult } from '../ssh.ts';
import type { AgentWithDelete } from '@cyborg-plugins/contracts';
import { bundle } from './kit.ts';
import { fakeSsh } from './link-kit.ts';

const SID = '11111111-1111-1111-1111-111111111111';
const line = (record: object): string => `${JSON.stringify(record)}\n`;
const until = async (what: string, cond: () => boolean): Promise<void> => {
  const end = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Файл событий на «хосте»: ssh отвечает на `wc -c < файл`, `tail -c +N файл` и чтение прошлого `head -c N файл | tail -c K`. */
function fakeFile(): { ssh: Ssh; append(text: string): void; calls: string[]; fail: { on: boolean } } {
  let content = '';
  const calls: string[] = [];
  const fail = { on: false };
  const ssh = {
    exec: async (_alias: string, cmd: string): Promise<SshResult> => {
      calls.push(cmd);
      if (fail.on) return { code: 255, stdout: '', stderr: 'Connection timed out' };
      const wc = /^wc -c < (\S+)$/.exec(cmd);
      if (wc) return { code: 0, stdout: `${String(new TextEncoder().encode(content).length)}\n`, stderr: '' };
      const tail = /^tail -c \+(\d+) (\S+)$/.exec(cmd);
      if (tail) return { code: 0, stdout: new TextDecoder().decode(new TextEncoder().encode(content).slice(Number(tail[1]) - 1)), stderr: '' };
      const past = /^head -c (\d+) (\S+) \| tail -c (\d+)$/.exec(cmd);
      if (past) return { code: 0, stdout: new TextDecoder().decode(new TextEncoder().encode(content).slice(0, Number(past[1])).slice(-Number(past[3]))), stderr: '' };
      return { code: 1, stdout: '', stderr: 'неизвестная команда' };
    },
  } as unknown as Ssh;
  return { ssh, append: (t) => void (content += t), calls, fail };
}

interface Opts extends Omit<Partial<AgentDeps>, 'service'> {
  /** Хост, который служба отдаст по `locate`. */
  host?: Host;
  /** Что отвечает служба сверх `locate`. */
  service?: Partial<Record<'wakeSession' | 'historyOf', unknown>>;
}

function agentWith(ssh: Ssh, { host: given, service: extra = {}, ...deps }: Opts = {}) {
  const host =
    given ??
    ({
      host: 'dev1',
      use: <T>(work: () => Promise<T>): Promise<T> => work(),
      closeIfIdle: () => undefined,
      ensure: () => Promise.resolve(),
      request: async () => ({ type: 'list', sessions: [{ sid: SID, dirs: ['/r/a'], cwd: '/h/a' }] }),
    } as unknown as Host);
  const service = {
    locate: async (id: unknown) => (id === SID ? { sid: SID, alias: 'dev1', host } : null),
    wakeSession: () => Promise.resolve({}),
    historyOf: () => Promise.resolve({ entries: [], unreachable: [] }),
    ...extra,
  } as unknown as RemoteService;
  return makeAgent({
    ssh,
    service,
    bundle: () => ({ version: 'v1', files: [] }),
    instance: 'i-1',
    projectOf: async () => undefined,
    sshVersion: async () => 'OpenSSH_9.6p1, OpenSSL 3.0',
    env: async () => ({}),
    adopt: async () => false,
    pollMs: 10,
    ...deps,
  });
}

const sleepingHost = { host: 'dev1', ensure: () => Promise.resolve(), use: <T>(work: () => Promise<T>): Promise<T> => work(), closeIfIdle: () => undefined, request: async () => ({ type: 'list', sessions: [{ sid: SID, asleep: true, dirs: ['/r/a'], cwd: '/h/a' }] }) } as unknown as Host;

describe('watch: события хуков claude на хосте читаются опросом файла сессии', () => {
  it('новая (разбуженная) сессия читается с начала, подхваченная живая - с конца: прошлое уже показано', async () => {
    const f = fakeFile();
    f.append(line({ hook_event_name: 'SessionStart', session_id: 'c-1', cwd: '/h/a' }));
    const live = agentWith(f.ssh);
    await live.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    const heard: AgentEvent[] = [];
    const sub = live.watch('tab', (e) => heard.push(e));
    await until('первый опрос', () => f.calls.some((c) => c.startsWith('tail')));
    assert.deepEqual(heard, [{ type: 'cwd', cwd: '/h/a' }], 'прошлое подхваченной сессии не повторяется: восстанавливается только её каталог');
    f.append(line({ hook_event_name: 'UserPromptSubmit' }));
    await until('prompt', () => heard.length === 2);
    assert.deepEqual(heard[1], { type: 'prompt' });
    sub.dispose();
  });

  it('подхваченная сессия: cwd из прошлых событий восстанавливается, терминалу назван размер pty на хосте', async () => {
    const f = fakeFile();
    f.append(line({ hook_event_name: 'SessionStart', session_id: 'c-1', cwd: '/h/a' }));
    f.append(line({ hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: '/h/a/.claude/worktrees/x' }));
    const host = { host: 'dev1', ensure: () => Promise.resolve(), use: <T>(work: () => Promise<T>): Promise<T> => work(), closeIfIdle: () => undefined, request: async () => ({ type: 'list', sessions: [{ sid: SID, dirs: ['/r/a'], cwd: '/h/a', cols: 100, rows: 30 }] }) } as unknown as Host;
    const a = agentWith(f.ssh, { host });
    const spec = await a.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    assert.deepEqual((spec as { size?: unknown }).size, { cols: 100, rows: 30 }, 'вкладка подхваченной сессии берёт размер pty до догона вывода');
    const heard: AgentEvent[] = [];
    const sub = a.watch('tab', (e) => heard.push(e));
    await until('cwd из прошлого', () => heard.length > 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(heard, [{ type: 'cwd', cwd: '/h/a/.claude/worktrees/x' }], 'из прошлого берётся только последний cwd');
    sub.dispose();
  });

  it('перевод: смена cwd, session с resumeId = идентификатору сессии, activity с инструментом, ожидание по белому списку; полуписаная строка ждёт перевода строки', async () => {
    const f = fakeFile();
    const woken = agentWith(f.ssh, { host: sleepingHost });
    await woken.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    f.append(line({ hook_event_name: 'SessionStart', session_id: 'c-1', cwd: '/h/a' }));
    f.append(line({ hook_event_name: 'PostToolUse', tool_name: 'Edit', cwd: '/h/a/.claude/worktrees/x' }));
    f.append('{"hook_event_name":"Notification","notification_type":"permission_prompt"');
    const heard: AgentEvent[] = [];
    const sub = woken.watch('tab', (e) => heard.push(e));
    await until('события', () => heard.length >= 4);
    assert.deepEqual(heard, [
      { type: 'cwd', cwd: '/h/a' },
      { type: 'session', resumeId: 'c-1' },
      { type: 'cwd', cwd: '/h/a/.claude/worktrees/x' },
      { type: 'activity', tool: 'Edit' },
    ]);
    f.append('}\n');
    await until('ожидание', () => heard.length === 5);
    assert.deepEqual(heard[4], { type: 'waiting', reason: 'Просит разрешение' });
    sub.dispose();
  });

  it('сбой связи не роняет подписку: опрос продолжается, события не теряются и не повторяются', async () => {
    const f = fakeFile();
    const a = agentWith(f.ssh, { host: sleepingHost });
    await a.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    const heard: AgentEvent[] = [];
    const sub = a.watch('tab', (e) => heard.push(e));
    f.append(line({ hook_event_name: 'UserPromptSubmit' }));
    await until('prompt', () => heard.length === 1);
    f.fail.on = true;
    f.append(line({ hook_event_name: 'UserPromptSubmit' }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(heard.length, 1, 'пока связи нет, событий нет');
    f.fail.on = false;
    await until('второй prompt после возвращения связи', () => heard.length === 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(heard.length, 2);
    sub.dispose();
    const calls = f.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.calls.length, calls, 'после dispose опроса нет');
  });

  it('без launch подписка молчит и ничего не опрашивает; ended убирает сессию', async () => {
    const f = fakeFile();
    const a = agentWith(f.ssh);
    a.watch('нет-такой', () => assert.fail('событие'));
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(f.calls, []);
    await a.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    assert.equal(await a.ended('tab', { code: 0 }), null);
    assert.equal(await a.ended('tab', { code: 255 }), null, 'обрыв ssh - не сбой агента: сессия на хосте жива, подхват - новый launch');
    assert.equal((await a.ended('tab', { code: 127 }))?.kind, 'notFound');
    const sub = a.watch('tab', () => assert.fail('событие'));
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(f.calls, [], 'после ended подписки на неё нет');
    sub.dispose();
  });
});

describe('launch спящей сессии', () => {
  it('сначала будит её службой (wake с её клонами), затем описывает терминал; живую не будит', async () => {
    const f = fakeFile();
    const woke: { sid: string; dirs: string[]; cwd: string }[] = [];
    const service = { wakeSession: (_h: unknown, sid: string, dirs: string[], cwd: string) => (woke.push({ sid, dirs, cwd }), Promise.resolve({})) };
    const sleeping = { host: 'dev1', ensure: () => Promise.resolve(), use: <T>(work: () => Promise<T>): Promise<T> => work(), closeIfIdle: () => undefined, request: async () => ({ type: 'list', sessions: [{ sid: SID, asleep: true, dirs: ['/r/a', '/r/b'], cwd: '/h/a' }] }) } as unknown as Host;
    const spec = await agentWith(f.ssh, { service, host: sleeping }).launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    assert.deepEqual(woke, [{ sid: SID, dirs: ['/r/a', '/r/b'], cwd: '/h/a' }]);
    assert.equal(spec.program, 'ssh');
    const live: unknown[] = [];
    await agentWith(f.ssh, { service: { wakeSession: () => (live.push(1), Promise.resolve({})) } }).launch({ sessionId: 'tab2', cwd: '/l', resumeId: SID });
    assert.deepEqual(live, [], 'работающая сессия не будится');
  });

  it('канал держится от проверки сессии до конца пробуждения: просьба другой операции закрыть его ждёт', async () => {
    const b = await bundle();
    const fake = fakeSsh(b.version, { reply: (m) => (m.type === 'list' ? { type: 'list', sessions: [{ sid: SID, asleep: true, dirs: ['/r/a'], cwd: '/h/a' }] } : m.type === 'wake' ? { type: 'woken' } : undefined) });
    const host = new Host({ host: 'dev1', ssh: fake.ssh as unknown as Ssh, bundle: b, instance: 'i-1', wanted: () => false });
    const woke: string[] = [];
    const wakeSession = async (h: Host): Promise<void> => {
      h.closeIfIdle();
      woke.push((await h.request({ type: 'wake' })).type);
    };
    await agentWith(fakeFile().ssh, { service: { wakeSession }, host }).launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    assert.deepEqual(woke, ['woken']);
    assert.equal(host.state, 'offline', 'после пробуждения отложенная просьба исполнена');
  });

  it('хост сессии - тот, что назвала служба: терминал идёт на него, сессия без хоста (служба вернула null) - запуск без цели', async () => {
    const f = fakeFile();
    const spec = await agentWith(f.ssh).launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    assert.equal(spec.args.at(-2), 'dev1');
    assert.match(spec.args.at(-1) ?? '', new RegExp(`client\\.sh attach ${SID} i-1$`));
    const none = await agentWith(f.ssh).launch({ sessionId: 'tab', cwd: '/l', resumeId: 'не-сессия' });
    assert.equal(none.program, '$SHELL');
  });
});

describe('facts и history', () => {
  it('history: недоступный хост не теряется - его с причиной отдаёт historyUnreachable того же каталога', async () => {
    const f = fakeFile();
    let lost = [{ host: 'dev1', reason: 'Permission denied (publickey)' }];
    const a = agentWith(f.ssh, { projectOf: async () => ({ repos: ['/r/a'], hosts: ['dev1'] }), service: { historyOf: () => Promise.resolve({ entries: [], unreachable: lost }) } });
    const unreachable = (a as unknown as AgentWithDelete).historyUnreachable;
    assert.deepEqual(await a.history('/r/a'), []);
    assert.deepEqual(await unreachable?.('/r/a'), [{ host: 'dev1', reason: 'Permission denied (publickey)' }]);
    lost = [];
    await a.history('/r/a');
    assert.deepEqual(await unreachable?.('/r/a'), [], 'хост вернулся - причины нет');
  });

  it('facts: ssh найден - версия из OpenSSH_x.y; не найден - found: false; возможности: resume, history, events', async () => {
    const f = fakeFile();
    assert.deepEqual(await agentWith(f.ssh).facts(), { id: 'claude-code-ssh', title: 'Claude Code на SSH-хосте', found: true, version: '9.6', capabilities: { resume: true, history: true, events: true, input: true } });
    const missing = await agentWith(f.ssh, { sshVersion: async () => undefined }).facts();
    assert.equal(missing.found, false);
    assert.equal('version' in missing, false);
  });

  it('history: репозиторий проекта получает только сессии своего запуска: «Сессии проекта» не повторяют их по числу репозиториев', async () => {
    const f = fakeFile();
    const entries = [{ id: SID, cwd: '/r/a', title: 'т', updated: 7, host: 'dev1' }];
    const a = agentWith(f.ssh, { projectOf: async () => ({ repos: ['/r/a', '/r/b'], hosts: ['dev1'] }), service: { historyOf: () => Promise.resolve({ entries, unreachable: [] }) } as unknown as RemoteService });
    assert.equal((await a.history('/r/a')).length, 1);
    assert.deepEqual(await a.history('/r/b'), []);
  });

  it('history: каталог вне проектов или проект без хостов - пусто, иначе записи службы с хостом (по нему ищут «Сессии проекта»)', async () => {
    const f = fakeFile();
    assert.deepEqual(await agentWith(f.ssh).history('/нет'), []);
    assert.deepEqual(await agentWith(f.ssh, { projectOf: async () => ({ repos: ['/r/a'], hosts: [] }) }).history('/r/a'), []);
    const entries = [{ id: `${SID}@dev1`, cwd: '/r/a', title: 'т', updated: 7, host: 'dev1' }];
    const a = agentWith(f.ssh, {
      projectOf: async () => ({ repos: ['/r/a'], hosts: ['dev1'] }),
      service: { historyOf: () => Promise.resolve({ entries, unreachable: [] }) } as unknown as RemoteService,
    });
    assert.deepEqual(await a.history('/r/a'), [{ id: `${SID}@dev1`, cwd: '/r/a', title: 'т', updated: 7, host: 'dev1' }]);
  });
});

describe('перевод хуков (копия agent-claude-code)', () => {
  it('waitingReason и translate: те же правила, что у локального агента', () => {
    assert.equal(waitingReason({ hook_event_name: 'Stop' }), 'Ход завершён, ждёт ответа');
    assert.equal(waitingReason({ hook_event_name: 'Stop', background_tasks: [{}] }), null);
    assert.equal(waitingReason({ hook_event_name: 'Notification', notification_type: 'idle_prompt' }), null);
    assert.deepEqual(translate({ hook_event_name: 'SessionStart', session_id: '--resume' }, undefined), []);
    assert.deepEqual(translate({ hook_event_name: 'SessionStart', session_id: SID }, undefined), [{ type: 'session', resumeId: SID }]);
    assert.deepEqual(translate({ hook_event_name: 'Stop', last_assistant_message: 'готово' }, undefined), [{ type: 'turnEnd', background: false, text: 'готово' }]);
    assert.deepEqual(translate({ hook_event_name: 'PostToolUse', tool_name: 'Edit', agent_id: 'sub' }, undefined), []);
  });

  it('wholeLines: только полные строки и их размер в байтах (кириллица - два байта)', () => {
    assert.deepEqual(wholeLines('{"a":"я"}\n{"b"'), { lines: ['{"a":"я"}'], bytes: new TextEncoder().encode('{"a":"я"}\n').length });
    assert.deepEqual(wholeLines('без перевода'), { lines: [], bytes: 0 });
    assert.deepEqual(wholeLines('a\n\n  \nb\n').lines, ['a', 'b']);
  });
});

// Перенос из test/remote-link.test.ts ai-cyborg: путь сокета на хосте длиннее sun_path. Расхождение: ai-cyborg отказывал в запуске («слишком длинный для сокета»),
// здесь терминал открывается без туннелей MCP и голоса, а причина уходит в журнал.
describe('launch: длинный домашний каталог на хосте', () => {
  const attach = async (home: string) => {
    const warnings: string[] = [];
    const adopted: string[] = [];
    const host = {
      host: 'dev1',
      home,
      use: <T>(work: () => Promise<T>): Promise<T> => work(),
      closeIfIdle: () => undefined,
      ensure: () => Promise.resolve(),
      request: async () => ({ type: 'list', sessions: [{ sid: SID, token: 'T'.repeat(43), dirs: ['/r/a'], cwd: '/h/a' }] }),
    } as unknown as Host;
    const agent = agentWith(fakeFile().ssh, {
      host,
      adopt: async (sessionId) => (adopted.push(sessionId), true),
      voice: { enabled: () => true, socketPath: async () => '/tmp/mic.sock', attach: () => undefined } as unknown as NonNullable<AgentDeps['voice']>,
      log: (message) => void warnings.push(message),
    });
    const spec = await agent.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID, tools: { url: 'http://127.0.0.1:9/mcp', token: 'local' } });
    return { forwards: spec.args.filter((a) => a === '-R').length, command: spec.args.join(' '), warnings, adopted };
  };

  it('в пределе: два проброса, MCP и голос', async () => {
    const r = await attach('/home/u');
    assert.equal(r.forwards, 2);
    assert.deepEqual(r.warnings, []);
  });

  it('сверх предела: проброса нет, токен не передаётся, обе причины в журнале', async () => {
    const r = await attach(`/home/${'x'.repeat(100)}`);
    assert.equal(r.forwards, 0);
    assert.doesNotMatch(r.command, /--mic=|--upstream=/);
    assert.deepEqual(r.adopted, []);
    assert.equal(r.warnings.length, 2);
    assert.match(r.warnings.join('\n'), /без MCP[\s\S]*без голоса/);
  });
});

// Перенос «SessionManager.say: удалённой - только после конца хода и тишины outboxDelayMs» ai-cyborg 0406ec7: правило удалённой держит признак ввода поставщика.
describe('acceptsInput: удалённой пишут только между ходами и после тишины хуков', () => {
  const QUIET = 120;
  const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  async function listening() {
    const f = fakeFile();
    const agent = agentWith(f.ssh, { host: sleepingHost, quietMs: QUIET });
    await agent.launch({ sessionId: 'tab', cwd: '/l', resumeId: SID });
    const seen: boolean[] = [];
    const input = agent.onInput?.('tab', (accepts) => seen.push(accepts));
    const sub = agent.watch('tab', () => undefined);
    const push = (event: object): void => f.append(line(event));
    const accepts = (): Promise<boolean> => agent.acceptsInput?.('tab') as Promise<boolean>;
    const opens = (): Promise<void> => until('ввод принимается', () => seen.at(-1) === true);
    return { f, agent, push, accepts, opens, seen, dispose: () => (input?.dispose(), sub.dispose()) };
  }

  it('ход не кончен - нет, и без вызовов инструментов; конец хода с фоновыми задачами - да после тишины, события фонового субагента её переносят', async () => {
    const t = await listening();
    assert.equal(await t.accepts(), false, 'сессия ещё не дала ни одного хука');
    t.push({ hook_event_name: 'SessionStart' });
    t.push({ hook_event_name: 'UserPromptSubmit' });
    t.push({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1' });
    t.push({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1' });
    await pause(QUIET * 2);
    assert.equal(await t.accepts(), false, 'ход не кончен');
    t.push({ hook_event_name: 'Stop', background_tasks: [{ id: 'b1' }] });
    for (let i = 0; i < 4; i++) {
      await pause(QUIET / 2);
      t.push({ hook_event_name: 'PostToolUse', tool_name: 'Bash', agent_id: 'a1' });
      assert.equal(await t.accepts(), false, 'фоновый субагент шлёт события');
    }
    assert.deepEqual(t.seen, [false]);
    await t.opens();
    assert.equal(await t.accepts(), true, 'пауза до фоновой задачи');
    t.push({ hook_event_name: 'PostToolUse', tool_name: 'Read' });
    assert.equal(await t.accepts(), false, 'модель проснулась - снова ход; ответ по только что прочитанному');
    t.push({ hook_event_name: 'Stop', session_crons: [{ id: 'c' }] });
    await t.opens();
    t.dispose();
  });

  it('открытый вызов фонового субагента и запрос разрешения держат ввод и после тишины; без связи с хостом - нет', async () => {
    const t = await listening();
    t.push({ hook_event_name: 'SessionStart' });
    await t.opens();
    t.push({ hook_event_name: 'Stop', background_tasks: [{ id: 'b1' }] });
    t.push({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'bg', agent_id: 'a1' });
    await pause(QUIET * 3);
    assert.equal(await t.accepts(), false, 'диалог разрешения субагента мог открыться, а уведомление - не дойти');
    t.push({ hook_event_name: 'SubagentStop', agent_id: 'a1' });
    await t.opens();
    t.push({ hook_event_name: 'Notification', notification_type: 'permission_prompt' });
    await pause(QUIET * 3);
    assert.equal(await t.accepts(), false);
    t.push({ hook_event_name: 'Stop' });
    await t.opens();
    t.f.fail.on = true;
    assert.equal(await t.accepts(), false);
    t.f.fail.on = false;
    await t.opens();
    await t.agent.ended('tab', { code: 0 });
    assert.equal(t.seen.at(-1), false);
    assert.equal(await t.accepts(), false);
    t.dispose();
  });
});
