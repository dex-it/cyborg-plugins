// S03 «Запрос разрешения и уведомление»: две сессии, в неактивной claude просит разрешение; переход к ней гасит уведомление. Окно в фокусе, как в прогоне ai-cyborg.
// Сверх записи: тот же запрос при окне без фокуса - единственный случай, когда новая сборка показывает уведомление; он держит заголовок и текст под проверкой.

import { all, click, sleep, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    const first = await w.ready();
    await w.key('CmdOrCtrl+Shift+N');
    await w.ready(1);
    const waits = async (count: number) => until('сессия ждёт', async () => (await w.sessionEvents()).filter((e) => e.change.type === 'waiting').length >= count);
    first.hooks.input('perm\r');
    await waits(1);
    await sleep(500);
    click(all(view.root, '#strip .tab')[0] as HTMLElement);
    await sleep(500);
    await w.settle();
    // Всё до этого места сравнивается с записью ai-cyborg.
    const observed = structuredClone(await w.observe());

    w.setFocus(false);
    await sleep(200);
    first.hooks.input('perm\r');
    await until('уведомление без фокуса', () => w.notifications.length > observed.notifications.length);
    return { ...observed, views: { вкладок: all(view.root, '#strip .tab').length }, 'без фокуса': w.normalize(w.notifications.slice(observed.notifications.length)) };
  },
};

export default scenario;
