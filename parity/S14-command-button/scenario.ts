// S14 «Кнопка-команда»: «Сливай» шлёт фразу с Enter; набор слоя «Проект» (прежний `workspace`) добавляет кнопку с {branch}, нажатие шлёт ветку.

import { barLabels, PHRASES, press } from '../player/bar.ts';
import { until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const PROJECT_BUTTONS = '[{"label": "Приберись"}, {"label": "Сливай"}, {"label": "Ветка", "text": "ветка {branch}", "submit": true}]';

const scenario: Scenario = {
  world: { buttons: PHRASES },
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    await w.ready();
    const sent = (): string => w.pty.procs[0]?.writes.join('') ?? '';
    await until('полоса', () => barLabels(view.root).length === 5);
    const before = barLabels(view.root);
    press(view.root, 'Сливай');
    await until('«сливай» с Enter', () => sent() === 'сливай\r');
    // Опросы «Статуса», начатые запуском, кончаются до записи: запись проекта запускает их заново, и это видно в `cli`.
    await w.settle();
    const saved = await w.kernel.runOwn('command-buttons', 'command-buttons.commands-save', PROJECT_BUTTONS, 'workspace');
    await until('кнопка проекта', () => barLabels(view.root).includes('Ветка'));
    press(view.root, 'Ветка');
    await until('ветка репозитория с Enter', () => sent() === 'сливай\rветка main\r');
    await w.settle();
    return { ...(await w.observe()), views: { кнопки: before, 'сохранение кнопок': { value: saved }, 'кнопки после': barLabels(view.root) } };
  },
};

export default scenario;
