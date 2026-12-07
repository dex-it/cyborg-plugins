// S06 «Старт сессии по задаче»: «Задачи» берут открытые задачи через gh, «Начать» создаёт сессию с промптом из ссылки.

import { mount as mountTasks } from '../../plugins/trackers/trackers/ui/tasks.ts';
import { all, click, one, rows, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  world: { gh: true },
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    const tasks = w.mount('trackers', 'tasks', mountTasks);
    await until('три задачи', () => all(tasks.root, '.task-row').length === 3);
    const titles = rows(tasks.root, '.task-row .task-title');
    click(one(tasks.root, '.task-row button', 'Начать'));
    await w.ready();
    await w.settle();
    return { ...(await w.observe()), views: { строки: titles, вкладок: all(view.root, '#strip .tab').length } };
  },
};

export default scenario;
