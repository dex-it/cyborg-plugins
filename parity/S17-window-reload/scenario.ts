// S17 «Перезагрузка окна»: вид сессий снят и смонтирован заново; новый терминал получает накопленный вывод, в том числе пришедший без вида, процесс claude один.
// Эталон новый: у ai-cyborg буфера вывода не было.

import { all, sleep, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    const first = await w.sessionsView();
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    const term = await w.ready();
    term.hooks.input('до перезагрузки\r');
    await until('эхо', () => term.text.includes('got: [до перезагрузки]'));
    first.dispose();
    w.pty.procs[0]?.feed('без окна\n');
    await until('вывод без вида', () => w.pty.procs[0]?.output.includes('got: [без окна]'));
    await sleep(300);
    const view = await w.sessionsView();
    const next = () => w.terms.at(-1);
    await until('вывод в новом терминале', () => next() !== term && next()?.text.includes('got: [без окна]'));
    next()?.hooks.input('после\r');
    await until('ввод в новом терминале', () => next()?.text.includes('got: [после]'));
    return {
      'запусков claude': w.pty.procs.length,
      вкладок: all(view.root, '#strip .tab').length,
      'строки нового терминала': (next()?.text ?? '').split('\n').filter((l) => l.startsWith('got:') || l === 'fake-claude ready'),
    };
  },
};

export default scenario;
