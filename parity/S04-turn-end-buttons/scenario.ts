// S04 «Кнопки конца хода»: из четырёх предложений модели на полосе две кнопки с ✦ после кнопок-команд, «Отправь» шлёт текст с Enter, «Вставь» - без.
// Переопределён решением D-00, п. 4: те же предложения, что фикстура кладёт в комментарий ответа, модель сдаёт инструментом `suggest_actions` до конца хода.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { barButton, barLabels, PHRASES, press } from '../player/bar.ts';
import { sleep, until } from '../player/dom.ts';
import { connect } from '../player/mcp.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  world: { buttons: PHRASES },
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    const term = await w.ready();
    const proc = w.pty.procs[0];
    const config = proc?.args.find((a) => a.startsWith('--mcp-config='))?.slice('--mcp-config='.length);
    assert.ok(proc && config, 'у сессии нет конфига MCP');
    const stop = JSON.parse(readFileSync(path.join(w.box.bin, 'suggest.json'), 'utf8')) as { last_assistant_message: string };
    const actions = JSON.parse(/\[.*\]/.exec(stop.last_assistant_message)?.[0] ?? '') as unknown[];
    await connect(config, proc.env.CYBORG_MCP_TOKEN ?? '').call('suggest_actions', { actions });
    // Конец хода: подставной claude пишет хук Stop.
    term.hooks.input('suggest\r');
    await until('кнопки на полосе, агент ждёт реплики', () => barLabels(view.root).length === 7 && barButton(view.root, '✦ Отправь')?.classList.contains('no-submit') === false);
    const [session] = (await w.kernel.runOwn('sessions', 'sessions.running')) as { sessionId: string }[];
    const offered = (await w.kernel.runOwn('sessions', 'sessions.actions', session?.sessionId)) as { actions: { label: string; text: string; submit?: boolean }[] };
    const before = barLabels(view.root);
    press(view.root, '✦ Отправь');
    await until('текст с Enter у claude', () => term.text.includes('got: [отправь это]'));
    press(view.root, '✦ Вставь');
    await until('вставка', () => proc.writes.join('').endsWith('вставь это'));
    // Enter идёт отдельной записью после паузы: ждём дольше неё, чтобы увидеть лишний.
    await sleep(400);
    await w.settle();
    return { ...(await w.observe()), views: { кнопки: before, 'кнопки после': barLabels(view.root) }, channels: { 'session:suggest': [{ id: 1, buttons: offered.actions.map((a) => ({ label: a.label, text: a.text, submit: a.submit === true })) }] } };
  },
};

export default scenario;
