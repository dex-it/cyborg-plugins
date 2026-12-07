// S07 «Ревью MR»: в «MR и PR» чужой MR несёт «Ревью», нажатие создаёт сессию с промптом ревью.

import { mount as mountMrs } from '../../plugins/trackers/trackers/ui/mrs.ts';
import { all, click, one, rows, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  world: { gh: true },
  async play(w) {
    await w.sessionsView();
    await w.statusButton();
    const mrs = w.mount('trackers', 'mrs', mountMrs);
    await until('MR и их детали', () => all(mrs.root, '.task-row').length > 0 && rows(mrs.root, '.task-meta').every((m) => !m.includes('…')));
    const buttons = rows(mrs.root, '.task-row .task-actions button');
    click(one(mrs.root, '.task-row button', 'Ревью'));
    await w.ready();
    await w.settle();
    return { ...(await w.observe()), views: { кнопки: buttons } };
  },
};

export default scenario;
