// S13 «Перетаскивание пути из дерева в терминал»: путь файла вставляется в терминал сессии, а не открывается.

import { mount as mountTree } from '../../plugins/code/files/ui/tree.ts';
import { all, one, textOf, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    const view = await w.sessionsView();
    const tree = w.mount('files', 'tree', mountTree);
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    await w.ready();
    const row = await until('строка a.txt', () => all(tree.root, '[draggable=true], .row').find((r) => r.draggable && textOf(r).startsWith('a.txt')));
    row.dispatchEvent(new window.Event('dragstart', { bubbles: true, cancelable: true }));
    one(view.root, '.term-host').dispatchEvent(new window.Event('drop', { bubbles: true, cancelable: true }));
    await until('путь вставлен', () => w.pty.procs[0]?.writes.join('').includes('a.txt'));
    await w.settle();
    return { ...(await w.observe()), views: {} };
  },
};

export default scenario;
