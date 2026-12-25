// Поведение удалённой вкладки из ai-cyborg на настоящем ядре: размер подхваченной, причина недоступного хоста в «Сессиях проекта», итог через плагин уведомлений.
// Поставщик агента удалённых сессий и плагин уведомлений подставные: их часть проверяют тесты самих плагинов.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SessionsV13 } from '@cyborg-plugins/contracts';
import type { AgentEvent, PluginContext, Remote } from '@cyborg-harness/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { OUTBOX_QUIET_MS } from '../delegation.ts';
import { mountHistory } from '../ui/history.ts';
import { FakeElement, until, withDocument } from './dom.ts';
import { rig, settle, type Rig } from './kit.ts';
import { mcpOf } from './mcp-kit.ts';
import { asRoot, mounted, uiRig } from './ui-kit.ts';

const SID = '11111111-1111-1111-1111-111111111111';
const SSH = ['-tt', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', '--'];

/** Агент с id `remote-sessions`: запуск называет размер pty на хосте, история - хост, который не ответил. */
function remoteAgent(lost: { host: string; reason: string }[] = [], history = false, size: () => unknown = () => ({ cols: 100, rows: 30 })): InlinePlugin {
  return {
    manifest: { id: 'remote-sessions', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.agent': '1.0' }, permissions: { launch: [{ program: 'ssh', args: SSH }] } },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide('cyborg.agent', '1.0', {
          facts: async () => ({ id: 'claude-code-ssh', title: 'Claude Code на SSH-хосте', found: true, capabilities: { resume: true, history, events: false } }),
          launch: async (request: { cwd: string }) => ({ program: 'ssh', args: [...SSH, 'dev1'], cwd: request.cwd, env: {}, size: size() }),
          watch: () => ({ dispose: () => undefined }),
          ended: async () => null,
          history: async () => [],
          historyUnreachable: async () => lost,
        } as never);
        return undefined;
      },
    },
  };
}

describe('удалённая вкладка', () => {
  it('подхваченная открывается в размере pty на хосте: терминал принимает его до накопленного вывода', async () => {
    await using r = await rig({ extra: [remoteAgent()] });
    await r.run('sessions.resume', { cwd: r.repoA, resumeId: SID, agent: 'remote-sessions' });
    assert.deepEqual([r.last().options.cols, r.last().options.rows], [100, 30]);
    r.last().emit('экран сессии');
    await mounted(r, async (m) => {
      const term = await until(() => m.ui.terms[0], 'терминал создан');
      await until(() => term.text.includes('экран сессии'), 'накопленный вывод показан');
      assert.deepEqual(term.resized, [{ cols: 100, rows: 30, after: 0 }]);
      // Активная вкладка: под окно подгоняется после разбора накопленного, а не сразу за вызовом записи.
      await until(() => term.fitted.length > 0, 'подгонка под окно');
      await settle(60);
      assert.deepEqual([...new Set(term.fitted)], [0], 'подгонки до разбора накопленного вывода нет');
    });
  });

  it('размер от поставщика берётся только целым от 1 до 1000 по обеим сторонам, иначе обычный размер', async () => {
    let size: unknown;
    await using r = await rig({ extra: [remoteAgent([], false, () => size)] });
    let n = 0;
    const opened = async (value: unknown): Promise<[number, number]> => {
      size = value;
      n++;
      await r.run('sessions.resume', { cwd: r.repoA, resumeId: `${String(n).padStart(8, '0')}-1111-1111-1111-111111111111`, agent: 'remote-sessions' });
      assert.equal(r.pty.procs.length, n, 'запуск прошёл');
      return [r.last().options.cols ?? 0, r.last().options.rows ?? 0];
    };
    const usual = await opened(undefined);
    assert.deepEqual(await opened({ cols: 1, rows: 1000 }), [1, 1000]);
    assert.deepEqual(await opened({ cols: 1000, rows: 1 }), [1000, 1]);
    for (const bad of [{ cols: 0, rows: 30 }, { cols: 100, rows: 0 }, { cols: -1, rows: 30 }, { cols: 1001, rows: 30 }, { cols: 100, rows: 1001 }, { cols: 100.5, rows: 30 }, { cols: '100', rows: 30 }]) {
      assert.deepEqual(await opened(bad), usual, JSON.stringify(bad));
    }
  });

  it('«Сессии проекта»: хост, не ответивший на историю, назван с причиной - пустой список не читается как «сессий нет»', async () => {
    const lost = [{ host: 'dev1', reason: 'Permission denied (publickey)' }];
    await using r = await rig({ extra: [remoteAgent(lost, true)] });
    await withDocument(async () => {
      const root = new FakeElement('div');
      const ui = uiRig(r, 'history');
      const view = mountHistory(asRoot(root), ui.ctx, { commandKey: (e) => e.ctrlKey });
      try {
        await until(() => root.find('note').textContent === 'Прошлых сессий нет', 'пустой список');
        assert.equal(root.find('unreachable').hidden, false);
        assert.equal(root.find('unreachable').textContent, 'dev1: нет связи (Permission denied (publickey)), спящие сессии не показаны');
        lost.length = 0;
        root.find('reload').fire('click');
        await until(() => root.find('unreachable').hidden, 'хост вернулся - причины нет');
      } finally {
        view.dispose();
        ui.dispose();
      }
    });
  });
});

describe('итог сессии без открывшей', () => {
  const report = async (r: Rig): Promise<void> => {
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    const proc = r.last();
    await r.armed(proc);
    await (await mcpOf(proc)).tool('open_session', { prompt: 'задание', repo: r.repoA });
    const child = r.last();
    await r.armed(child);
    const mcp = await mcpOf(child);
    await r.run('sessions.kill', sessionId);
    proc.exit(0);
    await until(() => r.events.some((e) => e.sessionId === sessionId && e.change.type === 'exit'), 'открывшая вышла');
    assert.equal((await mcp.tool('report_done', { status: 'ok', summary: 'готово' })).isError, false);
  };

  it('уходит в плагин уведомлений с id вкладки (выключатель и «вкладка на виду» - у него), а не в обход', async () => {
    const shown: [string | null, string, string][] = [];
    const system: string[] = [];
    const notices: InlinePlugin = {
      manifest: { id: 'session-notifications', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'session-notifications.outcome': '1.0' } },
      module: {
        activate(ctx: PluginContext) {
          ctx.contracts.provide('session-notifications.outcome', '1.0', { show: async (id: string | null, title: string, body: string) => void shown.push([id, title, body]), dismiss: async () => undefined } as never);
          return undefined;
        },
      },
    };
    await using r = await rig({ extra: [notices], os: { notify: (title) => void system.push(title) } });
    await report(r);
    await until(() => shown.length === 1, 'итог передан плагину уведомлений');
    assert.equal(typeof shown[0]?.[0], 'string');
    assert.match(shown[0]?.[2] ?? '', /^ok: готово/);
    assert.deepEqual(system, []);
  });
});

const TOKEN = 'R'.repeat(43);
const adopt = (r: Rig, sessionId: string): Promise<void> => (r.probe.contracts.get('cyborg.sessions', 1) as Remote<SessionsV13>).adoptRemote(sessionId, { host: 'dev1', sid: SID, token: TOKEN });

/** Подставной `remote-sessions` для связок `delegate.ts`: отметки об итоге, вкладки без связи и агент, чей ввод без связи не принимается. */
function remoteHost(host: { reports: string[]; lost: string[] }, events: { emit?: (event: AgentEvent) => void } = {}): InlinePlugin {
  return {
    manifest: { id: 'remote-sessions', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.agent': '1.0', 'cyborg.remote-sessions': '1.0' }, permissions: { launch: [{ program: 'ssh', args: SSH }] } },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide('cyborg.remote-sessions', '1.0', { report: async (sid: string) => void host.reports.push(sid), links: async () => host.lost } as never);
        ctx.contracts.provide('cyborg.agent', '1.0', {
          facts: async () => ({ id: 'claude-code-ssh', title: 'Claude Code на SSH-хосте', found: true, capabilities: { resume: true, history: false, events: true, input: true } }),
          launch: async (request: { cwd: string }) => ({ program: 'ssh', args: [...SSH, 'dev1'], cwd: request.cwd, env: {} }),
          watch: (_id: string, listener: (event: AgentEvent) => void) => ((events.emit = listener), { dispose: () => undefined }),
          ended: async () => null,
          history: async () => [],
          acceptsInput: async () => false,
          onInput: () => ({ dispose: () => undefined }),
        } as never);
        return undefined;
      },
    },
  };
}

describe('удалённая сессия: связки с хостом и уведомлениями', () => {
  it('принятый хостом итог доставляется и без начала нового круга здесь; запрос сессии снимает уведомление', async () => {
    const shown: (string | null)[] = [];
    const dismissed: string[] = [];
    const host = { reports: [] as string[], lost: [] as string[] };
    const notices: InlinePlugin = {
      manifest: { id: 'session-notifications', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'session-notifications.outcome': '1.0' } },
      module: {
        activate(ctx: PluginContext) {
          ctx.contracts.provide('session-notifications.outcome', '1.0', { show: async (id: string | null) => void shown.push(id), dismiss: async (id: string) => void dismissed.push(id) } as never);
          return undefined;
        },
      },
    };
    await using r = await rig({ extra: [notices, remoteHost(host)] });
    const { sessionId } = await r.sessions.create({ cwd: r.repoA });
    const proc = r.last();
    await r.armed(proc);
    const mcp = await mcpOf(proc);
    await adopt(r, sessionId);
    const report = async (summary: string): Promise<boolean> => {
      const params = { name: 'report_done', arguments: { status: 'ok', summary } };
      const res = await fetch(mcp.url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) });
      return ((await res.json()) as { result: { isError?: boolean } }).result.isError === true;
    };
    assert.equal(await report('первый'), false);
    assert.equal(await report('после перезапуска'), false, 'круг считает хост: принятый им итог не отвергается');
    assert.deepEqual(host.reports, [SID, SID]);
    await until(() => shown.length === 2, 'оба итога показаны');
    await r.hook(proc, { hook_event_name: 'UserPromptSubmit' });
    await until(() => dismissed.includes(sessionId), 'уведомление об итоге снято');
  });

  it('send_to_session без связи с хостом отказывает, а не молча ставит в очередь', async () => {
    const host = { reports: [] as string[], lost: [] as string[] };
    const events: { emit?: (event: AgentEvent) => void } = {};
    await using r = await rig({ extra: [remoteHost(host, events)] });
    await r.sessions.create({ cwd: r.repoA });
    const sender = r.last();
    await r.armed(sender);
    const mcp = await mcpOf(sender);
    const { sessionId } = (await r.run('sessions.resume', { cwd: r.repoA, resumeId: SID, agent: 'remote-sessions' })) as { sessionId: string };
    await adopt(r, sessionId);
    host.lost.push(SID);
    events.emit?.({ type: 'turnEnd', background: false });
    // Отказ получает только сессия, которой сообщение ушло бы сразу: ждущая и молчащая дольше порога.
    await new Promise((resolve) => setTimeout(resolve, OUTBOX_QUIET_MS + 200));
    const sent = await mcp.tool('send_to_session', { id: 2, message: 'привет' });
    assert.equal(sent.isError, true);
    assert.match(JSON.stringify(sent), /без связи с хостом/);
  });
});

