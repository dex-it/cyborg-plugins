// S19 «Инструменты сессий» (функция 15): сессия открывает соседнюю вкладку, сообщение соседке посреди вызова инструмента ждёт, работающую не закрыть без force.
// Ход соседки изображают события хуков, дописанные в её файл событий: так их пишет claude.

import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { all, sleep, until } from '../player/dom.ts';
import { connect } from '../player/mcp.ts';
import type { Scenario } from '../player/play.ts';
import { claudeLaunch } from '../player/world.ts';

const scenario: Scenario = {
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    await w.ready();
    const parent = w.pty.procs[0];
    const config = parent?.args.find((a) => a.startsWith('--mcp-config='))?.slice('--mcp-config='.length);
    assert.ok(parent && config, 'у сессии нет конфига MCP');
    const mcp = connect(config, parent.env.CYBORG_MCP_TOKEN ?? '');
    const tools = (await mcp.tools()).filter((t) => t.endsWith('_session') || t.endsWith('_sessions') || t === 'send_to_session');

    const opened = await mcp.call('open_session', { prompt: 'проверь сборку', repo: w.repo });
    const child = await until('процесс соседки', () => w.pty.procs[1]);
    await until('соседка запущена', () => child.output.includes('fake-claude ready'));
    // Третья вкладка открыта человеком: для первой она чужая.
    await w.key('CmdOrCtrl+Shift+N');
    const other = await until('процесс чужой вкладки', () => w.pty.procs[2]);
    await until('чужая вкладка запущена', () => other.output.includes('fake-claude ready'));
    const hook = (proc: typeof child, event: Record<string, unknown>) => appendFileSync(proc.env.CYBORG_EVENTS ?? '', `${JSON.stringify(event)}\n`);
    const state = async (id: number): Promise<string> => (JSON.parse((await mcp.call('list_sessions')).text) as { id: number; state: string }[]).find((s) => s.id === id)?.state ?? '';
    const begin = async (proc: typeof child, id: number, resume: string) => {
      hook(proc, { hook_event_name: 'SessionStart', session_id: resume });
      hook(proc, { hook_event_name: 'UserPromptSubmit' });
      await until(`сессия ${id} работает`, async () => (await state(id)) === 'working');
    };
    await begin(child, 2, '0b1f6c4e-2d3a-4b5c-8d7e-9f0a1b2c3d4e');
    await begin(other, 3, '1c2f6c4e-2d3a-4b5c-8d7e-9f0a1b2c3d4e');

    // Идёт вызов инструмента: в TUI может открыться запрос разрешения, и сообщение ждёт. Работающей без вызова локальной оно уходит сразу (D-26).
    hook(child, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1' });
    const sent = await mcp.call('send_to_session', { id: 2, message: 'и тесты' });
    await sleep(500);
    const early = child.writes.join('');
    hook(child, { hook_event_name: 'Stop' });
    await until('сообщение доставлено', () => child.writes.join('').endsWith('\r'));
    const delivered = child.writes.join('');

    const refused = await mcp.call('close_session', { id: 3 });
    const forced = await mcp.call('close_session', { id: 3, force: true });
    hook(child, { hook_event_name: 'UserPromptSubmit' });
    await until('дочерняя снова работает', async () => (await state(2)) === 'working');
    const own = await mcp.call('close_session', { id: 2 });
    await until('осталась одна вкладка', () => all(view.root, '#strip .tab').length === 1);

    return {
      инструменты: tools,
      открытие: w.normalize(opened.text),
      'задание соседке': claudeLaunch(child.args.slice(3)).start,
      'отправка работающей': { ошибка: sent.isError, 'ввод до конца хода': early },
      'ввод после конца хода': { вставка: delivered.startsWith('\x1b[200~'), 'есть текст': delivered.includes('и тесты'), 'отправлено Enter': delivered.endsWith('\x1b[201~\r') },
      'чужая работающая': { 'без force отказ': refused.isError && /работает/.test(refused.text), 'с force отказ': forced.isError },
      'своя дочерняя работающая без force отказ': own.isError,
      вкладок: all(view.root, '#strip .tab').length,
    };
  },
};

export default scenario;
