// S01 «Новая сессия и ссылка из вывода»: сочетание открывает сессию, ввод уходит в claude, клик по ссылке и пути в выводе открывает их средствами системы.

import { findLinks } from '../../plugins/sessions/sessions/ui/term-links.ts';
import { all, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    const view = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    const term = await w.ready();
    term.hooks.input('link\r');
    await until('вывод со ссылкой', () => term.text.includes(`${w.repo}/a.txt`));
    // Ссылки в строках вывода находит сам вид (`term-links.ts`), щелчок по ним зовёт openUrl и openPath терминала.
    for (const link of term.text.split('\n').filter((l) => !l.startsWith('ARGS:')).flatMap(findLinks)) {
      if (link.kind === 'url' && link.target === 'https://example.com/docs/start') term.hooks.openUrl(link.target);
      if (link.kind === 'path' && link.target === `${w.repo}/a.txt`) term.hooks.openPath(link.target);
    }
    await until('ссылка и путь открыты', () => w.opened.length >= 2);
    await w.settle();
    return { ...(await w.observe()), views: { вкладок: all(view.root, '#strip .tab').length } };
  },
};

export default scenario;
