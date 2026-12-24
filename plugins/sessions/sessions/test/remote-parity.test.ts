// Поведение удалённой вкладки из ai-cyborg на настоящем ядре: размер подхваченной, причина недоступного хоста в «Сессиях проекта», итог через плагин уведомлений.
// Поставщик агента удалённых сессий и плагин уведомлений подставные: их часть проверяют тесты самих плагинов.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { mountHistory } from '../ui/history.ts';
import { FakeElement, until, withDocument } from './dom.ts';
import { rig, type Rig } from './kit.ts';
import { mcpOf } from './mcp-kit.ts';
import { asRoot, mounted, uiRig } from './ui-kit.ts';

const SID = '11111111-1111-1111-1111-111111111111';
const SSH = ['-tt', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', '--'];

/** Агент с id `remote-sessions`: запуск называет размер pty на хосте, история - хост, который не ответил. */
function remoteAgent(lost: { host: string; reason: string }[] = [], history = false): InlinePlugin {
  return {
    manifest: { id: 'remote-sessions', version: '1.0.0', engines: { cyborg: '^1' }, provides: { 'cyborg.agent': '1.0' }, permissions: { launch: [{ program: 'ssh', args: SSH }] } },
    module: {
      activate(ctx: PluginContext) {
        ctx.contracts.provide('cyborg.agent', '1.0', {
          facts: async () => ({ id: 'claude-code-ssh', title: 'Claude Code на SSH-хосте', found: true, capabilities: { resume: true, history, events: false } }),
          launch: async (request: { cwd: string }) => ({ program: 'ssh', args: [...SSH, 'dev1'], cwd: request.cwd, env: {}, size: { cols: 100, rows: 30 } }),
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
    });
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
