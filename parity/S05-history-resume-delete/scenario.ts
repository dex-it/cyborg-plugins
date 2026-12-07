// S05 «Продолжение и удаление из истории»: журнал прошлой сессии виден в «Сессиях проекта», щелчок продолжает её, «×» с подтверждением стирает журнал.

import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { projectDirName } from '../../plugins/agents/agent-claude-code/history.ts';
import { mount as mountHistory } from '../../plugins/sessions/sessions/ui/history.ts';
import { all, click, one, rows, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

interface Step {
  do: string;
  file?: string;
  text?: string;
  mtime?: number;
}

const scenario: Scenario = {
  async play(w) {
    // Журнал прошлой сессии - тот же, что писала запись.
    const source = JSON.parse(readFileSync(path.join(import.meta.dirname, 'source.json'), 'utf8')) as { steps: Step[] };
    const write = source.steps.find((s) => s.do === 'write') as Required<Step>;
    const journal = path.join(w.home, '.claude', 'projects', projectDirName(w.repo), path.basename(write.file));
    mkdirSync(path.dirname(journal), { recursive: true });
    writeFileSync(journal, write.text.replaceAll('{repo}', w.repo));
    utimesSync(journal, write.mtime, write.mtime);

    await w.sessionsView();
    await w.statusButton();
    const history = w.mount('sessions', 'history', mountHistory);
    await until('запись истории', () => all(history.root, '.history-item')[0]);
    const title = rows(history.root, '.history-item .history-title')[0];
    click(one(history.root, '.history-item'));
    await w.ready();
    click(one(history.root, '.history-item .close'));
    await w.answer(await w.dialog('Удалить сессию'), 'yes');
    await until('запись удалена', () => all(history.root, '.history-item').length === 0);
    await w.settle();
    return { ...(await w.observe()), views: { запись: title, 'журнал стёрт': rows(history.root, '.history-item').join(' ') }, 'файл журнала': existsSync(journal) };
  },
};

export default scenario;
