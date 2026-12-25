// Пометка устаревшего окружения и перезапуск сессии (FR-21016, ST-21009) на настоящем ядре с настоящим `managed-env`. Утверждения блоков «устаревшие сессии»,
// «данные для перезапуска», «SessionManager.restart» src/main/sessions.test.ts и «план по ответу главного процесса» test/session-resume.test.ts ai-cyborg (0406ec7):
// окно больше не строит план само - вкладку (проект, каталоги, открывшую) продолжает главная часть из документа.
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { memoryStore, type InlinePlugin } from '@cyborg-harness/testing';
import type { TabInfo } from '../tab-info.ts';
import type { FakeElement } from './dom.ts';
import { until as untilUi } from './dom.ts';
import { claudeArgs, PLUGIN_DIR, rig, settle, until, UUID_A, UUID_B, type Proc, type Rig } from './kit.ts';
import { mcpOf } from './mcp-kit.ts';
import { mounted, titleOf } from './ui-kit.ts';

const ENV_DIR = path.resolve(PLUGIN_DIR, '..', '..', 'workbench', 'managed-env');
const ONE = '00000001';
const TWO = '00000002';
const FIRST = 'ЗНАЧЕНИЕ-ПЕРВОЕ';
const SECOND = 'ЗНАЧЕНИЕ-ВТОРОЕ';

interface Opened {
  sessionId: string;
}

const env = (r: Rig, name: string, ...args: unknown[]): Promise<unknown> => r.kernel.runOwn('managed-env', `managed-env.${name}`, ...args);

/** ENVT_A с двумя значениями, выбрано первое; TERM - собственное имя сессии, его смена пометки не даёт. */
async function defined(r: Rig): Promise<void> {
  await r.kernel.waitForJournal({ kind: 'activated', pluginId: 'managed-env' });
  const candidates = [
    { id: ONE, kind: 'literal', value: FIRST },
    { id: TWO, kind: 'literal', value: SECOND },
  ];
  await env(r, 'save', [{ name: 'ENVT_A', candidates }, { name: 'TERM', candidates }]);
  await env(r, 'select', 'ENVT_A', ONE);
}

const tabs = async (r: Rig): Promise<TabInfo[]> => (await r.run('sessions.tabs')) as TabInfo[];
const markOf = async (r: Rig, sessionId: string): Promise<TabInfo['env']> => (await tabs(r)).find((t) => t.sessionId === sessionId)?.env;
const docOf = async (r: Rig, sessionId: string): Promise<string> => {
  const doc = (await tabs(r)).find((t) => t.sessionId === sessionId)?.doc;
  assert.ok(doc, 'вкладки нет');
  return doc;
};
/** Номер разговора дошёл от хука: следом за записью журнала плагин сохраняет его во вкладку. */
async function resumable(r: Rig, id: string): Promise<void> {
  await until('разговор известен', () => r.logs.some((m) => m.endsWith(`сессия агента ${id}`)));
  await settle(100);
}

/** Сессия с первым значением; отметка окружения снимается следом за запуском. */
async function started(r: Rig, request: { cwd: string; addDirs?: string[] } = { cwd: r.repoA }): Promise<{ sessionId: string; proc: Proc }> {
  const { sessionId } = await r.sessions.create(request);
  const proc = r.last();
  assert.equal(proc.options.env.ENVT_A, FIRST, 'процесс получил выбранное');
  await settle(200);
  return { sessionId, proc };
}

/** Перезапуск: подставной терминал сам не выходит, выход после просьбы завершиться пишет тест. */
async function restart(r: Rig, doc: string, proc: Proc): Promise<Opened> {
  const pending = r.run('sessions.restart', doc) as Promise<Opened>;
  await until('процесс просят завершиться', () => proc.killed !== undefined);
  proc.exit(0);
  return pending;
}

describe('устаревшее окружение: пометка', () => {
  it('появляется после смены значения, снимается при возврате; собственное имя и вышедшая сессия не помечаются; значений во вкладке и журнале нет', async () => {
    await using r = await rig({ extra: [ENV_DIR] });
    await defined(r);
    const { sessionId, proc } = await started(r);
    assert.equal(await markOf(r, sessionId), undefined);
    await env(r, 'select', 'ENVT_A', TWO);
    await until('пометка', async () => (await markOf(r, sessionId)) !== undefined);
    assert.deepEqual(await markOf(r, sessionId), { names: ['ENVT_A'], restart: true });
    await env(r, 'select', 'ENVT_A', ONE);
    await until('пометка снята', async () => (await markOf(r, sessionId)) === undefined);
    await env(r, 'select', 'TERM', TWO);
    await settle(200);
    assert.equal(await markOf(r, sessionId), undefined, 'TERM - собственное имя');
    await env(r, 'select', 'ENVT_A', TWO);
    await until('пометка вернулась', async () => (await markOf(r, sessionId)) !== undefined);
    proc.exit(0);
    await until('выход', () => r.events.some((e) => e.change.type === 'exit'));
    assert.equal(await markOf(r, sessionId), undefined, 'вышедшая не помечается');
    const seen = JSON.stringify([r.kernel.documents, r.logs, r.kernel.journal, await tabs(r)]);
    assert.ok(!seen.includes(FIRST) && !seen.includes(SECOND));
    r.clean();
  });

  it('без плагина окружения вкладки без пометки', async () => {
    await using r = await rig();
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    await settle(100);
    assert.equal(await markOf(r, sessionId), undefined);
    r.clean();
  });
});

describe('перезапуск локальной сессии', () => {
  it('разговор продолжается в той же вкладке с тем же cwd и каталогами и с новым окружением', async () => {
    await using r = await rig({ extra: [ENV_DIR] });
    await defined(r);
    const { sessionId, proc } = await started(r, { cwd: r.repoA, addDirs: [r.repoB] });
    const doc = await docOf(r, sessionId);
    await r.armed(proc);
    await r.hook(proc, { hook_event_name: 'SessionStart', session_id: UUID_A });
    await resumable(r, UUID_A);
    await env(r, 'select', 'ENVT_A', TWO);
    await until('пометка', async () => (await markOf(r, sessionId)) !== undefined);

    const opened = await restart(r, doc, proc);
    const next = r.last();
    assert.notEqual(next, proc);
    assert.deepEqual(claudeArgs(next).slice(0, 2), ['--resume', UUID_A]);
    assert.equal(next.options.cwd, r.repoA);
    assert.deepEqual(next.args.slice(-2), ['--add-dir', r.repoB]);
    assert.equal(next.options.env.ENVT_A, SECOND);
    assert.deepEqual(r.kernel.documents.map((d) => d.id), [doc], 'та же вкладка');
    await settle(200);
    assert.equal(await markOf(r, opened.sessionId), undefined);
    r.clean();
  });

  it('без разговора и у вышедшей перезапуска нет: процесс не тронут', async () => {
    await using r = await rig({ extra: [ENV_DIR] });
    await defined(r);
    const { sessionId, proc } = await started(r);
    const doc = await docOf(r, sessionId);
    await assert.rejects(r.run('sessions.restart', doc), /разговор в ней ещё не начат/);
    assert.equal(proc.killed, undefined);
    proc.exit(0);
    await until('выход', () => r.events.some((e) => e.change.type === 'exit'));
    await assert.rejects(r.run('sessions.restart', doc), /уже завершена/);
    assert.equal(r.pty.procs.length, 1);
  });

  /** Человек открыл сессию, она открыла дочернюю; у обеих начат разговор. */
  async function family(r: Rig): Promise<{ parent: Proc; child: Proc; doc: string; parentId: string }> {
    const { sessionId: parentId, proc: parent } = await started(r, { cwd: r.repoA, addDirs: [r.repoB] });
    await r.armed(parent);
    const answer = await (await mcpOf(parent)).tool('open_session', { prompt: 'задание', repo: r.repoB });
    assert.equal(answer.isError, false, answer.text);
    const child = r.last();
    await r.armed(child);
    await r.hook(child, { hook_event_name: 'SessionStart', session_id: UUID_B });
    await resumable(r, UUID_B);
    const doc = r.kernel.documents[1]?.id;
    assert.ok(doc);
    return { parent, child, doc, parentId };
  }

  it('дочерняя возвращается под ту же открывшую: выход прежней ей не сообщается, итог новой доходит', async () => {
    await using r = await rig({ extra: [ENV_DIR] });
    await defined(r);
    const f = await family(r);
    await restart(r, f.doc, f.child);
    const next = r.last();
    await r.armed(next);
    const rows = (await r.run('sessions.family')) as { label: string; parent?: string }[];
    assert.deepEqual(rows.map((x) => x.label), ['CC1', 'CC2 ↳1'], 'номер и открывшая прежние');
    assert.equal(rows[1]?.parent, f.parentId);
    const ok = await (await mcpOf(next)).tool('report_done', { status: 'ok', summary: 'готово' });
    assert.equal(ok.isError, false, ok.text);
    await r.hook(f.parent, { hook_event_name: 'Stop' });
    await until('итог у открывшей', () => f.parent.writes.length === 2, 6000);
    assert.deepEqual(f.parent.writes, ['\x1b[200~Итог сессии CC2: ok\n\nготово\x1b[201~', '\r'], 'сообщения о выходе прежней нет');
  });

  it('новая не открылась: открывшей сообщают о выходе дочерней', async () => {
    await using r = await rig({ extra: [ENV_DIR] });
    await defined(r);
    const f = await family(r);
    r.projects.repos = [r.repoA];
    await assert.rejects(restart(r, f.doc, f.child), /не входит в репозитории проектов/);
    await r.hook(f.parent, { hook_event_name: 'Stop' });
    await until('сообщение о выходе', () => f.parent.writes.length === 2, 6000);
    assert.match(f.parent.writes[0] ?? '', /CC2/);
  });
});

const REMOTE_SID = '33333333-3333-3333-3333-333333333333';
const TOOL_SID = '44444444-4444-4444-4444-444444444444';
const SSH = ['-tt', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', '--'];

/** Подставной remote-sessions: агент запускает ssh, действия на хосте записываются. */
function fakeRemote(): { plugin: InlinePlugin; calls: string[]; refuse: { value: string | null } } {
  const calls: string[] = [];
  const refuse: { value: string | null } = { value: null };
  return {
    calls,
    refuse,
    plugin: {
      manifest: {
        id: 'remote-sessions',
        version: '1.0.0',
        engines: { cyborg: '^1' },
        provides: { 'cyborg.agent': '1.0', 'cyborg.remote-sessions': '1.0' },
        permissions: { launch: [{ program: 'ssh', args: SSH }] },
      },
      module: {
        activate(ctx) {
          ctx.contracts.provide('cyborg.remote-sessions', '1.0', {
            sleep: async (sid: string) => {
              if (refuse.value !== null) throw new Error(refuse.value);
              calls.push(`sleep ${sid}`);
            },
            close: async () => '',
            hosts: async () => ['dev1'],
            prepare: async () => undefined,
            createTask: async () => ({ resumeId: TOOL_SID }),
          } as never);
          ctx.contracts.provide('cyborg.agent', '1.0', {
            facts: async () => ({ id: 'claude-code-ssh', title: 'Claude Code на SSH-хосте', found: true, capabilities: { resume: true, history: false, events: false } }),
            launch: async (request) => {
              calls.push(`launch ${String(request.resumeId)}`);
              return { program: 'ssh', args: [...SSH, 'dev1', 'attach'], cwd: request.cwd, env: {} };
            },
            watch: () => ({ dispose: () => undefined }),
            ended: async () => null,
            history: async () => [],
          });
          return undefined;
        },
      },
    },
  };
}

describe('перезапуск удалённой сессии', () => {
  it('открытая человеком засыпает на хосте и поднимается в той же вкладке; отказ усыпить оставляет её работать', async () => {
    const remote = fakeRemote();
    await using r = await rig({ extra: [ENV_DIR, remote.plugin] });
    await defined(r);
    const { sessionId } = (await r.run('sessions.resume', { cwd: r.repoA, resumeId: REMOTE_SID, agent: 'remote-sessions' })) as Opened;
    const proc = r.last();
    await settle(200);
    const doc = await docOf(r, sessionId);
    await env(r, 'select', 'ENVT_A', TWO);
    await until('пометка', async () => (await markOf(r, sessionId)) !== undefined);
    assert.equal((await markOf(r, sessionId))?.restart, true);

    remote.refuse.value = 'демон на хосте старой версии не усыпляет сессию по запросу';
    await assert.rejects(r.run('sessions.restart', doc), /старой версии/);
    assert.equal(proc.killed, undefined);
    assert.equal(r.pty.procs.length, 1);

    remote.refuse.value = null;
    const pending = r.run('sessions.restart', doc) as Promise<Opened>;
    await until('сон на хосте', () => remote.calls.includes(`sleep ${REMOTE_SID}`));
    // Клиент attach выходит сам, получив `slept`.
    proc.exit(0);
    await pending;
    assert.deepEqual(remote.calls, [`launch ${REMOTE_SID}`, `sleep ${REMOTE_SID}`, `launch ${REMOTE_SID}`]);
    assert.equal(r.pty.procs.length, 2);
    assert.deepEqual(r.kernel.documents.map((d) => d.id), [doc]);
  });

  it('вкладка spawn_agent помечается без перезапуска', async () => {
    const remote = fakeRemote();
    await using r = await rig({ extra: [ENV_DIR, remote.plugin] });
    await defined(r);
    const { proc: parent } = await started(r);
    await r.armed(parent);
    const answer = await (await mcpOf(parent)).tool('spawn_agent', { host: 'dev1', repo: r.repoA, branch: 'feat', prompt: 'задание' });
    assert.equal(answer.isError, false, answer.text);
    const child = r.last();
    await settle(200);
    await env(r, 'select', 'ENVT_A', TWO);
    const row = async (): Promise<TabInfo | undefined> => (await tabs(r)).find((t) => t.agent === 'remote-sessions');
    await until('пометка', async () => (await row())?.env !== undefined);
    assert.equal((await row())?.env?.restart, false);
    await assert.rejects(r.run('sessions.restart', (await row())?.doc), /ведёт вызвавшая/);
    assert.equal(child.killed, undefined);
    assert.ok(!remote.calls.some((c) => c.startsWith('sleep')));
  });
});

describe('вид «Сессии»: пометка и кнопка перезапуска', () => {
  it('кнопка с именами переменных; перезапуск только после подтверждения, «Восстановить» во время него не предлагается', async () => {
    await using r = await rig({ extra: [ENV_DIR] });
    await defined(r);
    const { proc } = await started(r);
    await r.armed(proc);
    await r.hook(proc, { hook_event_name: 'SessionStart', session_id: UUID_A });
    await resumable(r, UUID_A);
    await mounted(r, async (m) => {
      await untilUi(() => m.tabs().length === 1, 'вкладка');
      const tab = (): FakeElement => m.tabs()[0] as FakeElement;
      const button = (): FakeElement => tab().byClass('env-restart')[0] as FakeElement;
      assert.equal(button().hidden, true);
      await env(r, 'select', 'ENVT_A', TWO);
      await untilUi(() => button().hidden === false, 'кнопка перезапуска');
      assert.equal(button().title, 'Окружение сессии устарело: ENVT_A. Перезапуск продолжит разговор с новым окружением.');
      assert.ok(tab().title.includes('Окружение сессии устарело: ENVT_A.'));
      assert.ok(tab().classList.contains('env-stale'));

      button().click();
      assert.equal(titleOf(await m.ui.answer('no')), 'Окружение изменилось');
      assert.equal(proc.killed, undefined);

      button().click();
      await m.ui.answer('yes');
      await until('процесс просят завершиться', () => proc.killed !== undefined);
      proc.exit(0);
      await until('новый процесс', () => r.pty.procs.length === 2);
      await untilUi(() => button().hidden === true && !tab().classList.contains('env-stale'), 'пометка снята');
      assert.ok(m.root.byClass('notice').every((n) => n.hidden), 'плашки «Сессия завершена» нет');
    });
  });
});

describe('устаревшее окружение: перезапуск хоста плагина', () => {
  it('показанная отметка не теряется, значений и свёрток в состоянии плагина нет; крестик и выход из приложения её стирают', async () => {
    const state = memoryStore();
    await using r = await rig({ extra: [ENV_DIR], state: state.store });
    await defined(r);
    const { sessionId } = await started(r);
    await env(r, 'select', 'ENVT_A', TWO);
    await until('пометка', async () => (await markOf(r, sessionId)) !== undefined);
    const saved = async (): Promise<{ stale?: Record<string, string[]> }> => ((await state.store.load('workspace'))?.sessions ?? {}) as { stale?: Record<string, string[]> };
    await until('имена записаны', async () => (await saved()).stale?.[sessionId]?.join() === 'ENVT_A');
    assert.doesNotMatch(JSON.stringify(await saved()), /[0-9a-f]{64}|ЗНАЧЕНИЕ/);

    await r.kernel.disable('sessions', { keepPty: true });
    await r.kernel.enable('sessions');
    await until('отметка после перезапуска хоста', async () => (await markOf(r, sessionId))?.names.join() === 'ENVT_A');

    await r.run('sessions.close-tab', r.kernel.documents[0]!.id);
    await until('записи нет', async () => Object.keys((await saved()).stale ?? {}).length === 0);
    await r.kernel.beforeQuit();
    assert.deepEqual(Object.keys(await saved()), ['$version'], 'выход из приложения стирает раздел');
    r.clean();
  });
});
