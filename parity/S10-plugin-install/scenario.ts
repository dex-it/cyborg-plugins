// S10 «Установка плагина Claude Code»: пункт меню открывает «Магазины», фильтр находит удалённый плагин, форма установки (область local по умолчанию),
// «Выполнить» зовёт `claude plugin install` без подтверждения чужих команд.

import { click, one, textOf, type, until } from '../player/dom.ts';
import { channels, openExtensions, rowButton } from '../player/extensions.ts';
import type { Scenario } from '../player/play.ts';

const scenario: Scenario = {
  world: { claudeHome: true },
  async play(w) {
    await w.sessionsView();
    await w.statusButton();
    const ext = await openExtensions(w, 'marketplaces');
    const { root } = ext.view;
    await until('магазин виден', () => textOf(one(root, '#ext-tree')).includes('smoke-market'));
    type(one(root, '#ext-filter'), 'smk-remote');
    click(await until('кнопка установки', () => rowButton(root, 'smk-remote', 'Установить…')));
    await until('форма установки', () => !one(root, '#ext-action').hidden && textOf(one(root, '#ext-action-title')).includes('smk-remote@smoke-market'));
    const scope = one<HTMLSelectElement>(root, '#ext-action-scope').value;
    click(one(root, '#ext-action-run'));
    await until('установка выполнена', () => textOf(one(root, '#ext-action-result')).includes('Готово: smk-remote@smoke-market'));
    await until('окно перечитано', () => channels(w)['extensions:load']?.length === 2 && channels(w)['extensions:usage']?.length === 2);
    await w.settle();
    const observed = { ...(await w.observe()), views: { область: scope }, channels: { 'menu:extensions': [ext.data.tab], ...w.normalize(channels(w)) } };
    await ext.close();
    return observed;
  },
};

export default scenario;
