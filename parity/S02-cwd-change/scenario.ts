// S02 «Смена рабочего каталога сессии»: хук после EnterWorktree переносит дерево файлов в worktree.

import { mount as mountTree } from '../../plugins/code/files/ui/tree.ts';
import { all, rows, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    await w.sessionsView();
    const tree = w.mount('files', 'tree', mountTree);
    await w.statusButton();
    await w.key('CmdOrCtrl+Shift+N');
    const term = await w.ready();
    term.hooks.input(`cd ${w.worktree}\r`);
    // Подсказка корня дерева сессии начинается с его пути.
    const root = (): string => (all(tree.root, '.row.root')[0]?.title ?? '').split('\n')[0] ?? '';
    await until('дерево в worktree', () => root() === w.worktree);
    // Раскрытый корень сессии либо показывает файлы, либо помечен «не прочитан».
    const read = await until('дерево прочитано', () => {
      const lines = rows(tree.root, '.row');
      return lines.some((l) => l.includes('не прочитан')) ? 'нет' : lines.some((l) => l.startsWith('a.txt')) ? 'да' : '';
    });
    await w.settle();
    return { ...(await w.observe()), views: w.normalize({ 'мета дерева': root() }), 'файлы worktree видны': read === 'да' };
  },
};

export default scenario;
