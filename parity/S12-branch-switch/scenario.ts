// S12 «Смена ветки в дереве»: кнопка ветки открывает перечень, выбор переключает репозиторий, дерево показывает новую ветку.

import { mount as mountTree } from '../../plugins/code/files/ui/tree.ts';
import { all, click, rows, textOf, until } from '../player/dom.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  async play(w) {
    await w.statusButton();
    const tree = w.mount('files', 'tree', mountTree);
    const button = () => all(tree.root, 'button.branch')[0];
    const lines = (): string => rows(tree.root, '.row').join(' ').replace(/\s+/g, ' ');
    await until('дерево с изменениями', () => button() && lines().includes('a.txt M'));
    const before = textOf(button());
    click(button() as HTMLElement);
    const item = await until('ветка в перечне', () => all(tree.root, '.branch-item').find((i) => textOf(i).includes('smk-5-feature')));
    click(item);
    await until('ветка сменилась', () => textOf(button()).includes('smk-5-feature') && lines().includes('a.txt M'));
    await w.settle();
    return { ...(await w.observe()), views: { 'ветка до': before, 'ветка после': textOf(button()), дерево: lines() }, 'ветка репозитория': w.git(w.repo, 'branch', '--show-current').trim() };
  },
};

export default scenario;
